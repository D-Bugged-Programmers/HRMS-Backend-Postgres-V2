// Purpose: with Work From Home off for a company, saved days no longer read as WFH anywhere in the web or mobile app. The
//   stored data is untouched; only what is sent out reads as an ordinary office day, so it all returns if WFH is switched on.
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { from, Observable } from 'rxjs';
import { map, switchMap } from 'rxjs/operators';
import { ModuleAccessService } from './module-access.service';

const SCREENS = /^\/?(api\/)?(attendance|dashboard|leave-tracker|employees|my-requests)(\/|\?|$)/;

export function hideWfh(value: unknown): void {
  if (Array.isArray(value)) return value.forEach(hideWfh);
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return;
  const row = value as Record<string, unknown>;
  if (row.workArrangement === 'WFH') {
    row.workArrangement = 'OFFICE';
    if ('workArrangementStatus' in row) row.workArrangementStatus = 'NONE';
  }
  Object.values(row).forEach(hideWfh);
}

@Injectable()
export class WfhHiddenInterceptor implements NestInterceptor {
  constructor(private readonly access: ModuleAccessService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request & { user?: { organizationId?: string } }>();
    const organizationId = req.user?.organizationId;
    if (req.method !== 'GET' || !organizationId || !SCREENS.test(req.url)) return next.handle();
    return from(this.access.disabledFor(organizationId)).pipe(
      switchMap((off) => next.handle().pipe(map((body) => {
        if (off.has('module.feature_wfh')) hideWfh(body);
        return body;
      }))),
    );
  }
}
