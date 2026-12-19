import type { FeatureRegistration } from '../../app/registration';
import { orchestratorChatBlock, workerReportChatBlock } from './chat-block';
import { OrchestratorAction } from './OrchestratorAction';
import { orchestratorRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    orchestrator: typeof orchestratorRoute;
  }
}

export default {
  shellRoutes: [{ route: orchestratorRoute, order: 60 }],
  // Before "+ Task" (V2OrchestratorHome.html, V2WorkerInfo.html).
  topBarActions: [{ id: 'orchestrator', Component: OrchestratorAction, order: 5 }],
  chatBlocks: [
    { ...orchestratorChatBlock, order: 10 },
    { ...workerReportChatBlock, order: 20 },
  ],
} satisfies FeatureRegistration;
