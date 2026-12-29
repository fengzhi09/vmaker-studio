import { z } from 'zod';

export const MAX_TRIPO_PROMPT = 1024;
export const TripoRegionSchema = z.enum(['cn', 'ov']);
export const TripoTransportSchema = z.enum(['cli', 'mcp']);
export const TripoTaskIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

const credits = z.number().finite().nonnegative();
export const TripoBalanceSchema = z.object({ balance: credits, frozen: credits });
export const TripoCreatedSchema = z.object({ taskId: TripoTaskIdSchema });
export const TripoTaskSchema = z.object({
  status: z.enum(['queued', 'pending', 'running', 'processing', 'success', 'failed', 'cancelled', 'banned', 'expired']),
  progress: z.number().min(0).max(100),
  credits: credits.optional(),
});

export type TripoRegion = z.infer<typeof TripoRegionSchema>;
export type TripoTransport = z.infer<typeof TripoTransportSchema>;
export type TripoStatus = { region: TripoRegion } & (
  | { configured: true; source: 'environment' | 'bashrc' }
  | { configured: false; source: 'none' }
);
export type TripoBalance = z.infer<typeof TripoBalanceSchema>;
export type TripoCreated = z.infer<typeof TripoCreatedSchema>;
export type TripoTask = z.infer<typeof TripoTaskSchema>;
export type TripoDownload = { src: string };
