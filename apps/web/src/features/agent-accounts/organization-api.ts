import {
  type AddAgentAccountRequest,
  AgentAccountOptionsSchema,
  AgentAccountPolicySchema,
  type AgentAccountPolicy,
  AgentAccountSchema,
  AgentAccountSharingSchema,
  type AgentAccountSharing,
  AgentAccountsListSchema,
  AgentAccountUsageSchema,
  AgentLoginSchema,
  organizationPath,
  type StartAgentLoginRequest,
  type SetDefaultAgentAccountRequest,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

const root = (id: string) => `${organizationPath(id)}/agent-accounts`;
const resource = (id: string, accountId: string, orgOwned: boolean, suffix = '') =>
  `${root(id)}/${encodeURIComponent(accountId)}${suffix}${orgOwned ? '?owner=organization' : ''}`;

/** Organization-scoped account management and selection requests. */
export const organizationAccountsApi = {
  options: (id: string, signal?: AbortSignal) =>
    apiJson('GET', `${root(id)}/options`, AgentAccountOptionsSchema, undefined, signal),
  list: (id: string, signal?: AbortSignal) =>
    apiJson('GET', root(id), AgentAccountsListSchema, undefined, signal),
  add: (id: string, request: AddAgentAccountRequest) =>
    apiJson('POST', root(id), AgentAccountSchema, request),
  login: (id: string, request: StartAgentLoginRequest) =>
    apiJson('POST', `${root(id)}/logins`, AgentLoginSchema, request),
  default: (id: string, request: SetDefaultAgentAccountRequest) =>
    apiJson('PUT', `${root(id)}/default`, AgentAccountsListSchema, request),
  rename: (id: string, accountId: string, orgOwned: boolean, label: string) =>
    apiVoid('PATCH', resource(id, accountId, orgOwned), { label }),
  remove: (id: string, accountId: string) => apiVoid('DELETE', resource(id, accountId, true)),
  policy: (id: string, signal?: AbortSignal) =>
    apiJson('GET', `${root(id)}/policy`, AgentAccountPolicySchema, undefined, signal),
  setPolicy: (id: string, request: AgentAccountPolicy) =>
    apiJson('PUT', `${root(id)}/policy`, AgentAccountPolicySchema, request),
  sharing: (id: string, accountId: string, orgOwned: boolean, signal?: AbortSignal) =>
    apiJson(
      'GET',
      resource(id, accountId, orgOwned, '/sharing'),
      AgentAccountSharingSchema,
      undefined,
      signal,
    ),
  setSharing: (id: string, accountId: string, orgOwned: boolean, request: AgentAccountSharing) =>
    apiJson(
      'PUT',
      resource(id, accountId, orgOwned, '/sharing'),
      AgentAccountSharingSchema,
      request,
    ),
  usage: (id: string, accountId: string, orgOwned: boolean, signal?: AbortSignal) =>
    apiJson(
      'GET',
      resource(id, accountId, orgOwned, '/usage'),
      AgentAccountUsageSchema,
      undefined,
      signal,
    ),
};
