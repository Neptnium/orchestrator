import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { ModelGatewayErrorCode, ModelGatewayRoute, ModelUpstream } from '@app/protocol';
import { z } from 'zod';

/** A safe, client-facing failure while constructing a configured upstream request. */
export class ModelProviderRefusal extends Error {
  constructor(
    readonly code: Extract<ModelGatewayErrorCode, 'invalid_request' | 'residency_denied'>,
  ) {
    super(code);
  }
}

/** A prepared request to a configured provider. */
export type PreparedModelRequest =
  | { kind: 'http'; url: URL; body: Buffer; headers: OutgoingHttpHeaders }
  | { kind: 'bedrock'; modelId: string; body: Buffer; mode: 'count' | 'stream' | 'json' };

const RequestBodySchema = z.looseObject({ model: z.string().min(1).max(512) });

/**
 * Maps the client model and encodes the request in the selected provider's format.
 * @param upstream - Explicit target selected by the gateway.
 * @param route - Client operation.
 * @param search - Query string from the client.
 * @param encoded - Bounded JSON body read from the client.
 * @param incoming - Client headers, used for supported Anthropic betas.
 * @param restricted - Whether any residency policy applies.
 * @returns A request ready for provider authentication.
 * @throws ModelProviderRefusal for unsupported input or cross-region Bedrock requests.
 */
export function prepareModelRequest(
  upstream: ModelUpstream,
  route: ModelGatewayRoute,
  search: string,
  encoded: Buffer,
  incoming: IncomingHttpHeaders,
  restricted: boolean,
): PreparedModelRequest {
  const body = parseBody(encoded);
  const model = Object.hasOwn(upstream.modelMap, body.model)
    ? (upstream.modelMap[body.model] ?? body.model)
    : upstream.provider === 'azure'
      ? upstream.deployment
      : body.model;
  if (upstream.provider === 'anthropic' || upstream.provider === 'openai') {
    // Preserve arbitrary vendor JSON as-is if the model didn't need rewriting.
    return http(
      new URL(`${upstream.baseUrl}${route.path}${search}`),
      model === body.model ? encoded : Buffer.from(JSON.stringify({ ...body, model })),
    );
  }
  if (upstream.provider === 'azure') {
    return http(
      new URL(`${upstream.endpoint}/openai${route.path}`),
      Buffer.from(JSON.stringify({ ...body, model })),
    );
  }
  const { model: _model, stream, ...fields } = body;
  const count = route.operation === 'count_tokens';
  if (upstream.provider === 'bedrock') {
    if (restricted && !regionalBedrockModel(upstream.region, model)) {
      throw new ModelProviderRefusal('residency_denied');
    }
    const betas = incoming['anthropic-beta'];
    const payload = {
      ...fields,
      ...(count && fields.max_tokens === undefined ? { max_tokens: 1 } : {}),
      anthropic_version: 'bedrock-2023-05-31',
      // The client uses a header, while Bedrock uses a list in the JSON body.
      ...(typeof betas === 'string'
        ? {
            anthropic_beta: betas
              .split(',')
              .map((beta) => beta.trim())
              .filter(Boolean),
          }
        : {}),
    };
    return {
      kind: 'bedrock',
      modelId: model,
      mode: count ? 'count' : stream === true ? 'stream' : 'json',
      body: Buffer.from(JSON.stringify(payload)),
    };
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(model))
    throw new ModelProviderRefusal('invalid_request');
  const { project, region } = upstream;
  const host =
    region === 'global'
      ? 'aiplatform.googleapis.com'
      : region === 'us' || region === 'eu'
        ? `aiplatform.${region}.rep.googleapis.com`
        : `${region}-aiplatform.googleapis.com`;
  const method = stream === true && !count ? 'streamRawPredict' : 'rawPredict';
  const publisherModel = count ? 'count-tokens' : encodeURIComponent(model);
  const url = new URL(
    `https://${host}/v1/projects/${project}/locations/${region}/publishers/anthropic/models/${publisherModel}:${method}`,
  );
  return http(
    url,
    Buffer.from(
      JSON.stringify({
        ...fields,
        ...(count ? { model } : stream === undefined ? {} : { stream }),
        anthropic_version: 'vertex-2023-10-16',
      }),
    ),
    {
      ...(typeof incoming['anthropic-beta'] === 'string'
        ? { 'anthropic-beta': incoming['anthropic-beta'] }
        : {}),
    },
  );
}

function parseBody(encoded: Buffer): z.infer<typeof RequestBodySchema> {
  try {
    return RequestBodySchema.parse(JSON.parse(encoded.toString('utf8')));
  } catch {
    throw new ModelProviderRefusal('invalid_request');
  }
}

function http(url: URL, body: Buffer, headers: OutgoingHttpHeaders = {}): PreparedModelRequest {
  return { kind: 'http', url, body, headers };
}

function regionalBedrockModel(region: string, model: string): boolean {
  const arn = /^arn:aws(?:-[a-z]+)*:bedrock:([^:]+)::foundation-model\/(.+)$/.exec(model);
  if (arn !== null && arn[1] !== region) return false;
  return /^anthropic\.claude[-a-zA-Z0-9_.]+-v\d+:\d+$/.test(arn?.[2] ?? model);
}
