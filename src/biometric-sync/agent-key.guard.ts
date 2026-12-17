// Purpose: authenticates the on-site biometric sync agent by its x-agent-key header.
// Important: the key is "<prefix>.<secret>"; the prefix finds the organization's agent row, and only the SHA-256 of the
//   secret is stored (same convention as the Face API key). The key is 256 random bits, so a fast hash is enough.
//   A disabled agent still authenticates, so it can read `enabled: false` from /config and stop; ingest refuses it.
//   When the agent has allowedIps, the key only works from those addresses (req.ip honours the `trust proxy` setting
//   in main.ts), so a key copied off the client PC is useless anywhere else.
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { BiometricAgent } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export const AGENT_KEY_HEADER = 'x-agent-key';

export const sha256Hex = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/** IPv4 clients can show up as IPv4-mapped IPv6 (::ffff:1.2.3.4). */
const normalizeIp = (ip: string) =>
  ip.toLowerCase().startsWith('::ffff:') && ip.includes('.')
    ? ip.slice(7)
    : ip.toLowerCase();

export function ipAllowed(ip: string | undefined, allowed: string[]): boolean {
  if (!ip) return false;
  const given = normalizeIp(ip);
  return allowed.some((a) => normalizeIp(a) === given);
}

type AgentRequest = Request & { biometricAgent?: BiometricAgent };

@Injectable()
export class AgentKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AgentRequest>();
    const header = req.headers[AGENT_KEY_HEADER];
    if (typeof header !== 'string' || header.length > 200)
      throw new UnauthorizedException('Invalid agent key.');

    const dot = header.indexOf('.');
    if (dot <= 0) throw new UnauthorizedException('Invalid agent key.');
    const prefix = header.slice(0, dot);
    const secret = header.slice(dot + 1);

    // BiometricAgent is looked up before the organization is known, so it is read through the unscoped client.
    const agent = await this.prisma.biometricAgent.findUnique({
      where: { keyPrefix: prefix },
    });
    if (!agent) throw new UnauthorizedException('Invalid agent key.');

    const given = Buffer.from(sha256Hex(secret), 'hex');
    const stored = Buffer.from(agent.keyHash, 'hex');
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
      throw new UnauthorizedException('Invalid agent key.');
    }

    if (agent.allowedIps.length && !ipAllowed(req.ip, agent.allowedIps)) {
      throw new ForbiddenException(
        'This agent is not allowed to connect from this network.',
      );
    }

    req.biometricAgent = agent;
    return true;
  }
}

export const CurrentAgent = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): BiometricAgent =>
    ctx.switchToHttp().getRequest<AgentRequest>().biometricAgent!,
);
