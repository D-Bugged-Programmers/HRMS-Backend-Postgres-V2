import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { AgentKeyGuard } from './agent-key.guard';
import { BiometricMonitorService } from './biometric-monitor.service';
import {
  BiometricSyncActivationController,
  BiometricSyncAdminController,
  BiometricSyncAgentController,
} from './biometric-sync.controller';
import { BiometricSyncService } from './biometric-sync.service';

// Case B biometric sync: see biometric-agent-go/README.md for the agent that runs on the client's server.
@Module({
  imports: [AttendanceModule, AuditLogModule],
  controllers: [
    BiometricSyncActivationController,
    BiometricSyncAgentController,
    BiometricSyncAdminController,
  ],
  providers: [BiometricSyncService, AgentKeyGuard, BiometricMonitorService],
  exports: [BiometricSyncService],
})
export class BiometricSyncModule {}
