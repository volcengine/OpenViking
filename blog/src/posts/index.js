import { registerPost } from '../blog-components';

import agentSwarmMemory from './agent-swarm-memory/index.jsx';
import agentRuntime from './agent-runtime/index.jsx';
import openvikingUserPeerModel from './openviking-user-peer-model/index.jsx';
import openvikingCodingAgent from './openviking-coding-agent/index.jsx';
import openvikingBenchmarkResults from './openviking-benchmark-results/index.jsx';
import openvikingTooManyAgents from './openviking-too-many-agents/index.jsx';
import openvikingContextDatabaseArchitecture from './openviking-context-database-architecture/index.jsx';
import openvikingContextDatabase from './openviking-context-database/index.jsx';
import vikingbotMemoryGame from './vikingbot-memory-game/index.jsx';
import openvikingAgentMemoryDesign from './openviking-agent-memory-design/index.jsx';
import agentAsAColleague from './agent-as-a-colleague/index.jsx';
import openvikingAgentPlugins from './openviking-agent-plugins/index.jsx';
import openvikingAgentHarness from './openviking-agent-harness/index.jsx';
import agentManagedContextWindows from './agent-managed-context-windows/index.jsx';
import shouldYouUseOpenViking from './should-you-use-openviking/index.jsx';
import deployOpenVikingOnDgxSpark from './deploy-openviking-on-dgx-spark/index.jsx';
import openvikingSuperagentGroupBot from './openviking-superagent-group-bot/index.jsx';
import openvikingGatewaySealSecrets from './openviking-gateway-seal-secrets/index.jsx';
import openvikingSuperagentPositioning from './openviking-superagent-positioning/index.jsx';

[openvikingSuperagentPositioning, openvikingGatewaySealSecrets, openvikingSuperagentGroupBot, deployOpenVikingOnDgxSpark, shouldYouUseOpenViking, agentManagedContextWindows, openvikingAgentHarness, openvikingAgentPlugins, agentAsAColleague, agentSwarmMemory, openvikingAgentMemoryDesign, openvikingUserPeerModel, openvikingBenchmarkResults, openvikingTooManyAgents, vikingbotMemoryGame, openvikingCodingAgent, agentRuntime, openvikingContextDatabaseArchitecture, openvikingContextDatabase].forEach(registerPost);
