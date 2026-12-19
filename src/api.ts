export type Access = 'private' | 'public';
export type Status = 'lobby' | 'playing' | 'closed';
export type CardInput = {text: string; category?: string};
export type Draft = {name: string; access: Access; collectionId: string | null; collectionVersion?: number; collectionName: string; cards: CardInput[]};
export type Collection = {id: string; name: string; version: number; cards: CardInput[]};
export type SessionLink = {id: string; code: string; status: Status};
export type Room = {id: string; saved: boolean; name: string; access: Access; collectionId: string | null; collectionName: string; active: SessionLink | null};
export type RoomDraft = {room: Room; draft: Draft; revision: number};
export type Invite = {id: string; name: string; access: Access; status: Status; occupied: number; member: boolean};
export type PublicRoom = SessionLink & {name: string; occupied: number};
export type User = {id: string; email: string; name: string; avatar: string};

export class ApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  try {
    const response = await fetch('/api' + path, {
      ...options,
      headers: {...(options.body ? {'Content-Type': 'application/json'} : {}), ...options.headers},
    });
    const body = await response.json();
    if (!response.ok) throw new ApiError(body.error ?? 'Permintaan gagal.', body.code ?? '', response.status);
    return body as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new Error('Koneksi bermasalah. Coba lagi.');
  }
}

export function json(method: string, body: unknown): RequestInit {
  return {method, body: JSON.stringify(body)};
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : 'Terjadi kesalahan. Coba lagi.';
}
