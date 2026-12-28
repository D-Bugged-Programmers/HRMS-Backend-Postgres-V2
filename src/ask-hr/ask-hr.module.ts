import { Module } from '@nestjs/common';
import { AskHrController } from './ask-hr.controller';
import { AskHrService } from './ask-hr.service';
import { DocumentsModule } from '../documents/documents.module';
import { PrivacyModule } from '../privacy/privacy.module';
import { LeavesModule } from '../leaves/leaves.module';
import { LettersModule } from '../letters/letters.module';
import { CompOffsModule } from '../comp-offs/comp-offs.module';

@Module({
  imports: [DocumentsModule, LettersModule, PrivacyModule, LeavesModule, CompOffsModule],
  controllers: [AskHrController],
  providers: [AskHrService],
})
export class AskHrModule {}
