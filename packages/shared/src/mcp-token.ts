import { z } from 'zod';

export const MCP_TOKEN_PREFIX = 'sk-vmk-';
export const MCP_TOKEN_RE = /^sk-vmk-[0-9a-f]{16}$/;

const RevisionSchema = z
  .number({ message: '令牌修订号无效' })
  .int('令牌修订号无效')
  .min(0, '令牌修订号无效')
  .safe();

export const McpTokenStatusSchema = z.object({
  revision: RevisionSchema,
  configured: z.boolean(),
}).strict();
export type McpTokenStatus = z.infer<typeof McpTokenStatusSchema>;

export const McpTokenGeneratedSchema = z.object({
  revision: RevisionSchema,
  configured: z.literal(true),
  token: z.string().regex(MCP_TOKEN_RE, 'MCP 令牌格式无效'),
}).strict();
export type McpTokenGenerated = z.infer<typeof McpTokenGeneratedSchema>;

export const McpTokenRevisionSchema = z.object({
  revision: RevisionSchema,
}).strict();
export type McpTokenRevision = z.infer<typeof McpTokenRevisionSchema>;
