import { call, Channel } from "./tauri"

export type SearchQuery = {
  root: string
  query: string
  regex: boolean
  caseSensitive: boolean
  wholeWord: boolean
  include: string
  exclude: string
  maxResults?: number
}

export type LineMatch = { line: number; col: number; colEnd: number; text: string; ranges: [number, number][] }
export type FileMatches = { path: string; matches: LineMatch[] }
export type SearchResult = { files: FileMatches[]; total: number; truncated: boolean; searched: number }

export type SearchEvent =
  | { kind: "start"; files: number }
  | { kind: "file"; file: FileMatches }
  | { kind: "done"; total: number; files: number; truncated: boolean; searched: number; cancelled: boolean }

export function searchText(query: SearchQuery): Promise<SearchResult> {
  return call<SearchResult>("search_text", { query })
}

export function searchTextStream(query: SearchQuery, requestId: string, onEvent: (event: SearchEvent) => void): Promise<void> {
  const channel = new Channel<SearchEvent>()
  channel.onmessage = onEvent
  return call<void>("search_text_stream", { query, requestId, onEvent: channel })
}

export function cancelSearch(requestId: string): Promise<void> {
  return call<void>("search_cancel", { requestId })
}

export function replaceInFiles(query: SearchQuery, replacement: string, paths: string[]) {
  return call<{ files: number; replacements: number }>("search_replace", { request: { query, replacement, paths } })
}
