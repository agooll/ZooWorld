export function isRoomWorkspaceId(value: unknown): value is string;
export function grantRoomWorkspace(dataDirectory: string, roomId: string, selectedFolder: string): string;
export function authorizedRoomWorkspace(dataDirectory: string | undefined, roomId: unknown, requested: unknown): string | undefined;
