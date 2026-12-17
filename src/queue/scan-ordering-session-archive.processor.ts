import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { ScanOrderingSessionArchiveService } from '../purely-profit/operations/scan-ordering/scan-ordering-session-archive.service';
import { ScanOrderingManualRoundArchiveService } from '../purely-profit/operations/scan-ordering/scan-ordering-manual-round-archive.service';

@Processor('scan-ordering-session-archive', { concurrency: 1 })
export class ScanOrderingSessionArchiveProcessor extends WorkerHost {
  constructor(
    private readonly archiveService: ScanOrderingSessionArchiveService,
    private readonly manualRoundArchiveService: ScanOrderingManualRoundArchiveService,
  ) {
    super();
  }

  async process(_job: Job<void, number, string>): Promise<number> {
    const archivedSessions =
      await this.archiveService.archiveEligibleSessions();
    const archivedManualRounds =
      await this.manualRoundArchiveService.archiveEligibleManualRounds();
    return archivedSessions + archivedManualRounds;
  }
}
