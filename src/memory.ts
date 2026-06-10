import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MemoryConfig } from './types.js';

export class MemoryStore {
  private config: MemoryConfig;

  constructor(private filePath: string = join(homedir(), '.luckin-mcp', 'config.json')) {
    this.config = this.load();
  }

  private load(): MemoryConfig {
    try {
      return JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch {
      return {};
    }
  }

  get(): MemoryConfig {
    return this.config;
  }

  update(fn: (c: MemoryConfig) => void): void {
    fn(this.config);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.config, null, 2));
  }
}
