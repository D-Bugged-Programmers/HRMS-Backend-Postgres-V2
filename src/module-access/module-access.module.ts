import { Global, Module } from '@nestjs/common';
import { ModuleAccessController } from './module-access.controller';
import { ModuleAccessService } from './module-access.service';
import { ModuleGuard } from './module.guard';
import { WfhHiddenInterceptor } from './wfh-hidden.interceptor';

// Global so the Control Center can clear the cache and app.module can register the guard.
@Global()
@Module({ controllers: [ModuleAccessController], providers: [ModuleAccessService, ModuleGuard, WfhHiddenInterceptor], exports: [ModuleAccessService, ModuleGuard, WfhHiddenInterceptor] })
export class ModuleAccessModule {}
