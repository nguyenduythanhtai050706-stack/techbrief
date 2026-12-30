import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsageService } from '../database/usage.service';

const pacificDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export const GEMINI_TIMEOUT_MS = 45_000;

function positiveLimit(value: string | undefined): number {
  const n = Number(value);
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

@Injectable()
export class GeminiQuotaService {
  private readonly rpm: number;
  private readonly tpm: number;
  private readonly rpd: number;
  private recent: { time: number; bytes: number }[] = [];
  private reserving = false;

  constructor(
    config: ConfigService,
    private readonly usage: UsageService,
  ) {
    this.rpm = positiveLimit(config.get<string>('GEMINI_RPM'));
    this.tpm = positiveLimit(config.get<string>('GEMINI_TPM'));
    this.rpd = positiveLimit(config.get<string>('GEMINI_RPD'));
  }

  get configured(): boolean {
    return !!(this.rpm && this.tpm && this.rpd);
  }

  async acquire(body: string, deadline: number): Promise<void> {
    // One sequential batch per worker. Estimate input tokens conservatively
    // with the UTF-8 size of the full request, including any repair prompt.
    const bytes = Buffer.byteLength(body);
    if (!this.configured || this.reserving || bytes > this.tpm) {
      throw new Error('GEMINI_QUOTA_LIMIT');
    }
    this.reserving = true;
    try {
      const now = Date.now();
      this.recent = this.recent.filter((call) => call.time > now - 60_000);
      let earliest =
        (this.recent.at(-1)?.time ?? -Infinity) + Math.ceil(60_000 / this.rpm);
      let total = this.recent.reduce((sum, call) => sum + call.bytes, bytes);
      for (const call of this.recent) {
        if (total <= this.tpm) break;
        earliest = Math.max(earliest, call.time + 60_000);
        total -= call.bytes;
      }
      if (Math.max(earliest, now) + GEMINI_TIMEOUT_MS > deadline) {
        throw new Error('GEMINI_QUOTA_LIMIT');
      }
      if (earliest > now)
        await new Promise((resolve) => setTimeout(resolve, earliest - now));

      const bucket = 'gemini:' + pacificDay.format(new Date());
      if (
        !(await this.usage.reserve(bucket, 1, this.rpd)) ||
        Date.now() + GEMINI_TIMEOUT_MS > deadline
      ) {
        throw new Error('GEMINI_QUOTA_LIMIT');
      }
      this.recent.push({ time: Date.now(), bytes });
    } finally {
      this.reserving = false;
    }
  }
}
