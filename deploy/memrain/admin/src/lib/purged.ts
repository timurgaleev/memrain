// The pages a person deleted for good (http/purged-items.ts).

export interface PurgedItem { source_id: string; slug: string; purged_at: string }
export interface PurgedPage { items: PurgedItem[]; has_more: boolean }
