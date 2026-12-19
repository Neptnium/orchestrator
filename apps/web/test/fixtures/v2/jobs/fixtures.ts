import { AgentJobsSchema, AgentJobsSummarySchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { json } from '../responses.ts';
import { emptyJobsFixture, jobsFixture, manyJobsFixture } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Jobs page state: the sample jobs by default. */
    jobs?: 'empty' | 'many';
  }
}

function response(state: 'empty' | 'many' | undefined) {
  if (state === 'empty') return emptyJobsFixture;
  return state === 'many' ? manyJobsFixture() : jobsFixture;
}

export default {
  samples: [
    { name: 'jobs', schema: AgentJobsSchema, value: jobsFixture },
    { name: 'no jobs', schema: AgentJobsSchema, value: emptyJobsFixture },
  ],
  routes: [
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/jobs$/,
      respond: (_request, { jobs }) => json(200, response(jobs)),
    },
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/jobs\/summary$/,
      respond: (_request, { jobs }) => {
        const list = response(jobs).jobs;
        return json(
          200,
          AgentJobsSummarySchema.parse({
            running: list.filter(({ group }) => group === 'running').length,
            waiting: list.filter(({ group }) => group === 'waiting').length,
          }),
        );
      },
    },
  ],
} satisfies FixtureContribution;
