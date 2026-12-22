import type { RenderedMarkdown } from '@app/protocol';

/** The repository a provider document belongs to. */
export interface DocumentRepository {
  /** Its host kind: the two write references differently. */
  provider: 'github' | 'gitlab';
  /** Origin of the host: `https://github.com`. */
  origin: string;
  /** Path of the repository on it: `owner/name`. */
  path: string;
}

/** What a piece of text refers to. */
export type ReferenceKind = 'document' | 'commit' | 'mention';

/** A reference found in a text. */
export interface Reference {
  /** The text as written: `#12`, `owner/repo#12`, a short SHA, `@login`. */
  text: string;
  /** Its page on the provider. */
  url: string;
  /** An issue, pull request or discussion; a commit; a person or a team. */
  kind: ReferenceKind;
}

/**
 * Splits a text into plain runs and references.
 * @returns The parts in order, or null when the text holds no reference.
 */
export type ReferenceFinder = (text: string) => (string | Reference)[] | null;

/** The references of one provider document. */
export interface DocumentReferences {
  /** Finds the references in a run of text. */
  find: ReferenceFinder;
  /**
   * The page the provider resolved a written address to: the address of an
   * issue that is a pull request there gives the pull request's page.
   *
   * @param href - An address written in the text.
   * @returns The resolved page, or `href` itself.
   */
  page: (href: string) => string;
}

/** Path of an issue, pull request, discussion or merge request: repository, kind, number. */
const DOCUMENT_PATH = /^\/(.+?)\/(?:-\/)?(issues|pull|discussions|merge_requests)\/(\d+)\/?$/;

/**
 * `#12` or `owner/repo#12` (group 1 the repository, 2 the number), `!12` on
 * GitLab (3, 4), `@login` or `@org/team` (5), a commit SHA (6). Each one
 * stands alone: not inside a word, a path or an address.
 */
const CANDIDATE =
  /(?<![\w/.#@!-])(?:((?:[\w.-]+\/)+[\w.-]+)?#(\d{1,15})|((?:[\w.-]+\/)+[\w.-]+)?!(\d{1,15})|@([a-z\d][a-z\d-]{0,38}(?:\/[\w.-]+)?)|([0-9a-f]{7,40}))(?![\w/-])/gi;

/**
 * Builds the reference finder of a provider document.
 *
 * @remarks
 * With the provider's own rendering (`rendered`, GitHub), a text is a
 * reference only when the provider linked it, and its page is the one the
 * provider resolved: `#12` opens the pull request when 12 is one, a number
 * that names nothing stays text, and commits and mentions are known. Without
 * it (GitLab, an older server), `#12` and `owner/repo#12` link to the issue
 * page by rule, `!12` to the merge request on GitLab, and commits and
 * mentions stay text: no cheap rule tells a SHA from a word, or a login
 * from an `@` in prose.
 *
 * @param repository - The document's repository; null when unknown (no reference then).
 * @param rendered - What the provider resolved in the body, when it said.
 * @returns The references, or null when nothing can be one.
 */
export function documentReferences(
  repository: DocumentRepository | null,
  rendered: RenderedMarkdown | undefined,
): DocumentReferences | null {
  if (repository === null) return null;
  const own = repository.path.toLowerCase();
  const documents = new Map<string, string>();
  const commits: { sha: string; url: string }[] = [];
  const mentions = new Map<string, string>();
  for (const { text, url } of rendered?.links ?? []) {
    const page = URL.parse(url);
    if (page?.origin !== repository.origin) continue;
    const document = DOCUMENT_PATH.exec(page.pathname);
    const commit = /^\/.+?\/(?:-\/)?commit\/([0-9a-f]{7,40})\/?$/.exec(page.pathname);
    if (document?.[1] !== undefined) {
      const mark = document[2] === 'merge_requests' ? '!' : '#';
      documents.set(`${document[1].toLowerCase()}${mark}${document[3] ?? ''}`, url);
    } else if (commit?.[1] !== undefined) {
      commits.push({ sha: commit[1], url });
    } else if (text.startsWith('@')) {
      mentions.set(text.toLowerCase(), url);
    }
  }
  const known = rendered !== undefined;
  const byRule = (path: string, mark: string, number: string): string | null => {
    if (repository.provider === 'gitlab') {
      return `${repository.origin}/${path}/-/${mark === '!' ? 'merge_requests' : 'issues'}/${number}`;
    }
    return mark === '#' ? `${repository.origin}/${path}/issues/${number}` : null;
  };

  const page = (href: string): string => {
    const address = URL.parse(href);
    if (address?.origin !== repository.origin) return href;
    const document = DOCUMENT_PATH.exec(address.pathname);
    if (document?.[1] === undefined || address.search !== '' || address.hash !== '') return href;
    const mark = document[2] === 'merge_requests' ? '!' : '#';
    return documents.get(`${document[1].toLowerCase()}${mark}${document[3] ?? ''}`) ?? href;
  };

  const find: ReferenceFinder = (text) => {
    if (!/[#@!]/.test(text) && commits.length === 0) return null;
    const parts: (string | Reference)[] = [];
    let last = 0;
    for (const match of text.matchAll(CANDIDATE)) {
      const [written, hashRepository, hashNumber, bangRepository, bangNumber, login, sha] = match;
      let reference: Reference | null = null;
      const number = hashNumber ?? bangNumber;
      if (number !== undefined) {
        const mark = hashNumber !== undefined ? '#' : '!';
        const path = (hashRepository ?? bangRepository ?? own).toLowerCase();
        const url = known
          ? documents.get(`${path}${mark}${String(Number(number))}`)
          : byRule(hashRepository ?? bangRepository ?? repository.path, mark, number);
        if (url != null) reference = { text: written, url, kind: 'document' };
      } else if (login !== undefined) {
        const url = mentions.get(written.toLowerCase());
        if (url !== undefined) reference = { text: written, url, kind: 'mention' };
      } else if (sha !== undefined) {
        const lower = sha.toLowerCase();
        const commit = commits.find((candidate) => candidate.sha.startsWith(lower));
        if (commit !== undefined) reference = { text: written, url: commit.url, kind: 'commit' };
      }
      if (reference === null) continue;
      if (match.index > last) parts.push(text.slice(last, match.index));
      parts.push(reference);
      last = match.index + written.length;
    }
    if (parts.length === 0) return null;
    if (last < text.length) parts.push(text.slice(last));
    return parts;
  };
  return { find, page };
}
