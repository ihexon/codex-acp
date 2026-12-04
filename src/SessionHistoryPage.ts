import {z} from "zod";

export const SESSION_HISTORY_CAPABILITY = "com.oomol.leina/sessionHistory";
export const SESSION_HISTORY_PAGE = "_com.oomol.leina/history/page";
export const HISTORY_PAGE_SIZE = 100;

export const historyPageParams = z.object({
    sessionId: z.string().min(1).max(512),
    cursor: z.string().min(1).max(4096),
});

export interface RecentHistory {
    before?: string | null;
}
