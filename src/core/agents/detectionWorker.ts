import { parentPort, workerData } from 'node:worker_threads';
import { AGENT_ADAPTERS, configureDesktopPath, type AgentDetection } from './adapters.js';
import { registeredWindowsCliPath } from '../windowsCliPath.js';
import { registeredClaudeDesktop } from '../windowsClaudeDesktop.js';

// This worker only reads client installation/configuration locations. It never
// creates a store, imports accounts, writes configuration, or starts a client.
async function scan(port: NonNullable<typeof parentPort>) {
  try {
    configureDesktopPath(typeof workerData?.exePath === 'string' ? workerData.exePath : undefined);
    const data: Record<string, AgentDetection> = {};
    const registeredPath = registeredWindowsCliPath();
    // Windows desktop registration/resource probes can take several seconds.
    // Finish the inexpensive CLI/manual clients first so a timeout preserves them.
    const scanAdapter = async (adapter: (typeof AGENT_ADAPTERS)[number]) => {
      try { data[adapter.id] = adapter.detect(adapter.category === 'cli' ? await registeredPath : ''); }
      catch { data[adapter.id] = { installed: false, configured: false, detectionError: '暂时无法检测此客户端，请稍后重新检测。' }; }
      if (adapter.id === 'claude-desktop') data[adapter.id] = await registeredClaudeDesktop(data[adapter.id]);
      port.postMessage({ type: 'progress', id: adapter.id, detection: data[adapter.id] });
    };
    await Promise.all(AGENT_ADAPTERS.filter(adapter => adapter.id !== 'chatgpt-desktop').map(scanAdapter));
    for (const adapter of AGENT_ADAPTERS.filter(adapter => adapter.id === 'chatgpt-desktop')) await scanAdapter(adapter);
    port.postMessage({ type: 'complete', data });
  } catch {
    // Never send subprocess output or parser errors back to the renderer.
    port.postMessage({ type: 'failed' });
  } finally { port.close(); }
}
if (parentPort) void scan(parentPort);
