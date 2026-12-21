export const BRIDGE_INFO_PATH: string;
export function agentBridgePlugin(): {
  name: string;
  apply: 'serve';
  configureServer(server: { middlewares: { use(path: string, fn: (req: unknown, res: unknown) => void): void } }): void;
};
