import { X509Certificate } from 'node:crypto';
import { DOMParser, type Element } from '@xmldom/xmldom';
import { InvitationEmailSchema, SAML_METADATA_LIMIT } from '@app/protocol';
import { publicHttpsGet } from '../projects/default-branch.js';

const METADATA_NS = 'urn:oasis:names:tc:SAML:2.0:metadata';
const ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const DSIG_NS = 'http://www.w3.org/2000/09/xmldsig#';
const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

/** Maximum age of both a request and an accepted assertion. */
export const SAML_TTL_MS = 5 * 60_000;

/** Clock skew tolerated into the future for issue and start times. */
export const SAML_CLOCK_SKEW_MS = 30_000;

function xmlRoot(xml: string): Element {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Document types are forbidden');
  const root = new DOMParser({
    onError: () => {
      throw new Error('Invalid XML');
    },
  }).parseFromString(xml, 'application/xml').documentElement;
  if (root === null) throw new Error('Missing document element');
  return root;
}

function children(node: Element, ns: string, name: string): Element[] {
  return Array.from(node.childNodes).filter(
    (child): child is Element =>
      child.nodeType === 1 && child.namespaceURI === ns && child.localName === name,
  );
}

function one(nodes: Element[]): Element {
  const [node] = nodes;
  if (nodes.length !== 1 || node === undefined) throw new Error('Expected exactly one XML element');
  return node;
}

function text(node: Element): string {
  if (Array.from(node.childNodes).some((child) => child.nodeType !== 3 && child.nodeType !== 4)) {
    throw new Error('Expected XML text');
  }
  return node.textContent ?? '';
}

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Expected a credential-free HTTPS URL');
  }
  return url;
}

/**
 * Imports IdP metadata with bounded HTTPS retrieval or directly from uploaded XML.
 * @param source - Metadata origin and value.
 * @returns IdP issuer, redirect endpoint and pinned X.509 signing certificates.
 * @throws Error when the metadata cannot be retrieved or contains no usable IdP.
 */
export async function importSamlMetadata(source: { kind: 'url' | 'xml'; value: string }) {
  const xml = source.kind === 'xml' ? source.value : await fetchMetadata(httpsUrl(source.value));
  if (Buffer.byteLength(xml) > SAML_METADATA_LIMIT) throw new Error('Metadata is too large');
  const root = xmlRoot(xml);
  const entity =
    root.localName === 'EntitiesDescriptor' && root.namespaceURI === METADATA_NS
      ? one(children(root, METADATA_NS, 'EntityDescriptor'))
      : root;
  if (entity.localName !== 'EntityDescriptor' || entity.namespaceURI !== METADATA_NS) {
    throw new Error('Expected IdP EntityDescriptor');
  }
  const issuer = entity.getAttribute('entityID');
  const idp = one(
    children(entity, METADATA_NS, 'IDPSSODescriptor').filter((element) =>
      element
        .getAttribute('protocolSupportEnumeration')
        ?.split(/\s+/)
        .includes('urn:oasis:names:tc:SAML:2.0:protocol'),
    ),
  );
  const redirect = children(idp, METADATA_NS, 'SingleSignOnService').find(
    (element) => element.getAttribute('Binding') === REDIRECT,
  );
  const entryPoint = httpsUrl(redirect?.getAttribute('Location') ?? '').href;
  const certificates = children(idp, METADATA_NS, 'KeyDescriptor')
    .filter((element) => !element.hasAttribute('use') || element.getAttribute('use') === 'signing')
    .flatMap((element) => children(element, DSIG_NS, 'KeyInfo'))
    .flatMap((element) => children(element, DSIG_NS, 'X509Data'))
    .flatMap((element) => children(element, DSIG_NS, 'X509Certificate'))
    .map((element) =>
      new X509Certificate(Buffer.from(text(element).replace(/\s+/g, ''), 'base64')).toString(),
    );
  if (!issuer || issuer.length > 1024 || certificates.length === 0 || certificates.length > 8) {
    throw new Error('Expected an issuer and up to eight signing certificates');
  }
  return { issuer, entry_point: entryPoint, certificates: [...new Set(certificates)] };
}

async function fetchMetadata(url: URL): Promise<string> {
  const { status, body } = await publicHttpsGet(url, AbortSignal.timeout(10_000));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (status !== 200 || size > SAML_METADATA_LIMIT) throw new Error('Metadata request failed');
    chunks.push(Buffer.from(chunk));
  }
  if (status !== 200) throw new Error('Metadata request failed');
  return Buffer.concat(chunks).toString('utf8');
}

function timestamp(element: Element, name: string): number {
  const value = element.getAttribute(name) ?? '';
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return NaN;
  return Date.parse(value);
}

function timely(element: Element, now: number): boolean {
  return (
    timestamp(element, 'NotOnOrAfter') > now &&
    (!element.hasAttribute('NotBefore') ||
      timestamp(element, 'NotBefore') <= now + SAML_CLOCK_SKEW_MS)
  );
}

/**
 * Applies the SP's strict bearer profile to the already signature-verified assertion.
 * @param xml - Verified assertion from Node-SAML's getAssertionXml accessor.
 * @param expected - Flow binding, IdP configuration and clock.
 * @returns Stable subject, normalized email and assertion identifier.
 * @throws Error when a required condition or identity attribute is missing or invalid.
 */
export function samlIdentity(
  xml: string,
  expected: {
    callbackUrl: string;
    requestId: string;
    issuer: string;
    emailAttribute: string;
    now: number;
  },
) {
  const assertion = xmlRoot(xml);
  if (
    assertion.namespaceURI !== ASSERTION_NS ||
    assertion.localName !== 'Assertion' ||
    assertion.getAttribute('Version') !== '2.0'
  )
    throw new Error('Expected a SAML 2.0 assertion');
  const { now } = expected;
  const issued = timestamp(assertion, 'IssueInstant');
  const assertionId = assertion.getAttribute('ID');
  const conditions = one(children(assertion, ASSERTION_NS, 'Conditions'));
  const restrictions = children(conditions, ASSERTION_NS, 'AudienceRestriction');
  const authn = one(children(assertion, ASSERTION_NS, 'AuthnStatement'));
  if (
    !assertionId ||
    assertionId.length > 256 ||
    !(issued > now - SAML_TTL_MS && issued <= now + SAML_CLOCK_SKEW_MS) ||
    text(one(children(assertion, ASSERTION_NS, 'Issuer'))) !== expected.issuer ||
    !timely(conditions, now) ||
    restrictions.length === 0 ||
    !restrictions.every((restriction) =>
      children(restriction, ASSERTION_NS, 'Audience').some(
        (audience) => text(audience) === expected.callbackUrl,
      ),
    ) ||
    !(timestamp(authn, 'AuthnInstant') <= now + SAML_CLOCK_SKEW_MS) ||
    (authn.hasAttribute('SessionNotOnOrAfter') && !(timestamp(authn, 'SessionNotOnOrAfter') > now))
  ) {
    throw new Error('Invalid assertion conditions');
  }
  const subject = one(children(assertion, ASSERTION_NS, 'Subject'));
  const confirmed = children(subject, ASSERTION_NS, 'SubjectConfirmation').some((confirmation) => {
    const [data, extra] = children(confirmation, ASSERTION_NS, 'SubjectConfirmationData');
    return (
      confirmation.getAttribute('Method') === BEARER &&
      data !== undefined &&
      extra === undefined &&
      data.getAttribute('Recipient') === expected.callbackUrl &&
      data.getAttribute('InResponseTo') === expected.requestId &&
      timely(data, now)
    );
  });
  const nameId = one(children(subject, ASSERTION_NS, 'NameID'));
  const name = text(nameId);
  if (
    !confirmed ||
    !name.trim() ||
    name.length > 1024 ||
    nameId.getAttribute('Format') === 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient'
  ) {
    throw new Error('Invalid bearer confirmation or NameID');
  }
  const attributes = children(assertion, ASSERTION_NS, 'AttributeStatement')
    .flatMap((statement) => children(statement, ASSERTION_NS, 'Attribute'))
    .filter((attribute) => attribute.getAttribute('Name') === expected.emailAttribute);
  const email = InvitationEmailSchema.parse(
    attributes.length === 0 && nameId.getAttribute('Format') === EMAIL_FORMAT
      ? name
      : text(one(children(one(attributes), ASSERTION_NS, 'AttributeValue'))),
  );
  return { assertionId, subject: name, email };
}
