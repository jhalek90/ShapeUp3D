// Protocol and version facts shared by the bridge, the MCP server and the CLI.
//
// PROTOCOL is the bridge <-> page message protocol. The page sends it in `hello`, the
// bridge answers with its own in `welcome` (or refuses with a mismatch message). The
// package's major version equals PROTOCOL, so `npx shapeup3d-mcp@<protocol>` always
// speaks to a page of that protocol. A test checks VERSION against package.json.

export const PROTOCOL = 1;
export const VERSION = '1.0.0';
export const PACKAGE_NAME = 'shapeup3d-mcp';

/** What to tell the user when page and bridge speak different protocols; null if they match. */
export function protocolMismatchMessage(pageProtocol, bridgeProtocol = PROTOCOL) {
  const page = Number(pageProtocol);
  if (page === bridgeProtocol) return null;
  if (!Number.isInteger(page) || page < bridgeProtocol) {
    return `This ShapeUp3d page is older than your ${PACKAGE_NAME} bridge (protocol ${Number.isInteger(page) ? page : '?'} vs ${bridgeProtocol}). Reload the page to update it, or run an older bridge: npx ${PACKAGE_NAME}@${Number.isInteger(page) ? page : 1}.`;
  }
  return `Your ${PACKAGE_NAME} bridge is older than this ShapeUp3d page (protocol ${bridgeProtocol} vs ${page}). Update the bridge: run npx ${PACKAGE_NAME}@latest (in your agent's MCP config, then restart the agent session).`;
}
