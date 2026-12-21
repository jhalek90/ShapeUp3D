export const PROTOCOL: number;
export const VERSION: string;
export const PACKAGE_NAME: string;
export function protocolMismatchMessage(pageProtocol: unknown, bridgeProtocol?: number): string | null;
