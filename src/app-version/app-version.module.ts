import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { MaintenanceModule } from '../maintenance/maintenance.module';
import { AppVersionController } from './app-version.controller';

@Module({
  imports: [MaintenanceModule, JwtModule.register({})],
  controllers: [AppVersionController],
})
export class AppVersionModule {}
