import type { OrderItem } from './types.js';

export interface Draft {
  deptId: number; deptName: string; longitude: number; latitude: number;
  productList: OrderItem[]; couponCodeList: string[];
  productName: string; price: number;
}

export class DraftStore {
  private seq = 0;
  private map = new Map<string, Draft>();

  create(d: Draft): string {
    const id = `draft-${++this.seq}`;
    this.map.set(id, d);
    return id;
  }

  get(id: string): Draft | undefined {
    return this.map.get(id);
  }

  delete(id: string): void {
    this.map.delete(id);
  }
}
