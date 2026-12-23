/**
 * Environment for an mcp-proxy started on behalf of a side panel chat. The tag
 * tells the hub this is the user's own chat, so it may use the tab in view.
 */
export function proxyEnv(name, port) {
  const env = { AGENTCHAT_CLIENT: `panel:${name}` };
  if (port) env.AGENTCHAT_PORT = String(port);
  return env;
}
