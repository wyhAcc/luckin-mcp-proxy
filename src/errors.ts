export class UpstreamError extends Error {
  constructor(public code: number, message: string, public hint?: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** 业务约束违反、用户输入问题等，消息直接面向用户 */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

export function hintFor(msg: string): string | undefined {
  if (msg.includes('AI商品检索失败')) return '换一个更简短的商品关键词重试';
  if (msg.includes('非法参数')) return '上游接口参数校验失败，可换用搜索方式指定商品属性';
  return undefined;
}
