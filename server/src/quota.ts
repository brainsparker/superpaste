import { readJsonBody } from "./request.ts";

export const DEFAULT_PRINCIPAL_DAILY_LIMITS = { trial: 15, licensed: 100 } as const;
export const DEFAULT_TRIAL_LENGTH_DAYS = 7;

export interface QuotaRequest {
    principal: string;
    tier: "trial" | "licensed";
    /** Tier-wide daily ceiling. Required for reserve and status. */
    globalLimit?: number;
    /** Per-principal daily ceiling; defaults by tier. */
    principalLimit?: number;
    trialDays?: number;
    operation?: "reserve" | "status" | "refund";
    /** Reservation id returned by reserve; required for refund. */
    reservation?: string;
}
interface ReservationRecord { day: string; principal: string; refunded?: boolean }

const positiveInt = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
const optionalPositiveInt = (value: unknown) => value === undefined || positiveInt(value);
const RESERVATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Stale reservation records deleted per reserve. Refunds only apply to the current day. */
const PRUNE_BATCH = 8;

/** A coordinator per tier atomically owns principal and global capacity. */
export class QuotaLedger {
    constructor(private readonly state: DurableObjectState) { }
    async fetch(request: Request): Promise<Response> {
        const input = await readJsonBody(request, 2048) as QuotaRequest;
        const operation = input?.operation ?? "reserve";
        if (!input || !["trial", "licensed"].includes(input.tier) || !/^[a-f0-9]{64}$/.test(input.principal)
            || !["reserve", "status", "refund"].includes(operation)
            || (operation !== "refund" && !positiveInt(input.globalLimit))
            || !optionalPositiveInt(input.principalLimit) || !optionalPositiveInt(input.trialDays)
            || (operation === "refund" && (typeof input.reservation !== "string" || !RESERVATION_ID.test(input.reservation))))
            return Response.json({ error: "bad_reservation" }, { status: 400 });
        const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
        const limit = input.principalLimit ?? DEFAULT_PRINCIPAL_DAILY_LIMITS[input.tier];
        const trialMs = (input.trialDays ?? DEFAULT_TRIAL_LENGTH_DAYS) * 86400_000;
        const globalKey = `global:${day}`, principalKey = `usage:${day}:${input.principal}`;
        const result = await this.state.storage.transaction(async (txn) => {
            if (operation === "refund") {
                // A refund only reverses a reservation made today by the same
                // principal, once. Older days' counters are left alone because
                // today's counter never included them.
                const key = `reservation:${day}:${input.reservation}`;
                const record = await txn.get<ReservationRecord>(key);
                if (!record || record.refunded || record.principal !== input.principal || record.day !== day)
                    return { status: 200, refunded: false };
                const global = (await txn.get<number>(globalKey)) ?? 0, count = (await txn.get<number>(principalKey)) ?? 0;
                await txn.put({ [globalKey]: Math.max(0, global - 1), [principalKey]: Math.max(0, count - 1), [key]: { ...record, refunded: true } });
                return { status: 200, refunded: true };
            }
            const firstKey = `trial:${input.principal}`;
            const first = input.tier === "trial" ? await txn.get<number>(firstKey) : undefined;
            const trialExpiresAt = first === undefined ? null : first + trialMs;
            if (operation === "status") return { status: 200, trial_expires_at: trialExpiresAt };
            if (trialExpiresAt !== null && trialExpiresAt <= now) {
                const days = input.trialDays ?? DEFAULT_TRIAL_LENGTH_DAYS;
                return { status: 402, error: "trial_expired", message: `Your ${days}-day free trial has ended.`, trial_expires_at: trialExpiresAt };
            }
            const global = (await txn.get<number>(globalKey)) ?? 0, count = (await txn.get<number>(principalKey)) ?? 0;
            if (count >= limit)
                return { status: 429, error: "rate_limited", message: "Daily limit reached. Resets at midnight UTC." };
            // Tier-wide exhaustion is not the user's own limit, so it gets its own code.
            if (global >= input.globalLimit!)
                return { status: 503, error: "service_busy", message: "SuperPaste is at capacity right now. Try again later." };
            if (input.tier === "trial" && first === undefined)
                await txn.put(firstKey, now);
            const reservation = crypto.randomUUID();
            await txn.put({ [globalKey]: global + 1, [principalKey]: count + 1, [`reservation:${day}:${reservation}`]: { day, principal: input.principal } satisfies ReservationRecord });
            // Keys sort by day, so the first entries under the prefix are the oldest.
            const stale = await txn.list({ prefix: "reservation:", limit: PRUNE_BATCH });
            const expired = [...stale.keys()].filter(key => !key.startsWith(`reservation:${day}:`));
            if (expired.length) await txn.delete(expired);
            return { status: 200, reservation_id: reservation, trial_expires_at: input.tier === "trial" ? (trialExpiresAt ?? now + trialMs) : null };
        });
        // Once reserved, failures remain charged unless the Worker saw a definite
        // upstream rejection or an unusable result and asked for a refund.
        return Response.json(result, { status: result.status });
    }
}
