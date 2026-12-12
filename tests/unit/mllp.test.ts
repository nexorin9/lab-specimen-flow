import { describe, expect, it } from 'vitest';
import { createConnection, type Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MLLP_CARRIAGE_RETURN,
  MLLP_END_BLOCK,
  MLLP_MAX_BUFFER_BYTES,
  MLLP_START_BLOCK,
  MllpError,
  MllpFrameDecoder,
  MllpPendingQueue,
  MllpServer,
  minuteBucket,
  mllpBindOptions,
  probeMllpEndpoint,
  tryDecodeMllpBytes,
} from '../../src/adapters/hl7/mllp.ts';
import { MLLP_ERROR_CODES, MLLP_ERROR_CODE_META } from '../../src/core/codes.ts';

/**
 * MLLP 本机监听（任务 24）。
 *
 * 覆盖现场真会遇到的五类情况：半截包 / 帧截断 / 连接被拒 /
 * 断线期间标本入队不丢且恢复后按序补传 / 绑了非本机地址被拒。
 * 外加帧解码器（纯函数）与字节解码（UTF-8 → GB18030）的边界。
 */

const FIXTURE = fileURLToPath(new URL('../fixtures/oru-sample.hl7', import.meta.url));

function readFixture(): string {
  return readFileSync(FIXTURE, 'utf8');
}

/** 按标本号与控制号派生一份报文（同一份脱敏样例，不新增患者信息） */
function messageWith(specimenNo: string, controlId: string): string {
  return readFixture().replace(/LAB202612091234/g, specimenNo).replace(/MSG00001/g, controlId);
}

/** 加 MLLP 帧封装：VT 帧头 + FS 帧尾 + CR */
function frame(body: string): string {
  return `${MLLP_START_BLOCK}${body}${MLLP_END_BLOCK}${MLLP_CARRIAGE_RETURN}`;
}

/** 十六进制字符串 → Buffer */
function hex(text: string): Buffer {
  const bytes = text.replace(/\s+/g, '').match(/.{2}/g) ?? [];
  return Buffer.from(bytes.map((byte) => parseInt(byte, 16)));
}

/** GB18030 四字节序列（U+20000）夹在 GBK 正文里 */
const GB18030_BYTES = hex(
  'ca d0 b5 da d2 bb c8 cb c3 f1 d2 bd d4 ba bc ec d1 e9 bf c6 bd e1 b9 fb 95 32 82 36 b5 bc b3 f6 b1 ed',
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await sleep(5);
  }
}

function connectTo(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

describe('MLLP 帧解码器', () => {
  it('一条完整帧解出正文，帧尾后的 CR 被吃掉', () => {
    const decoder = new MllpFrameDecoder(() => '2026-12-09T09:41:00.000Z');
    const frames = decoder.push(frame('MSH|^~\\&|A'));
    expect(frames).toHaveLength(1);
    expect(frames[0].payload).toBe('MSH|^~\\&|A');
    expect(frames[0].index).toBe(1);
    expect(decoder.pendingBytes()).toBe(0);
  });

  it('半截包：没收全不吐帧，攒齐了才吐一条', () => {
    const decoder = new MllpFrameDecoder();
    const whole = frame('MSH|^~\\&|ABCDEFG');
    const cut = 8;
    expect(decoder.push(whole.slice(0, cut))).toHaveLength(0);
    expect(decoder.pendingBytes()).toBeGreaterThan(0);
    const frames = decoder.push(whole.slice(cut));
    expect(frames).toHaveLength(1);
    expect(frames[0].payload).toBe('MSH|^~\\&|ABCDEFG');
  });

  it('一次 push 里两帧也拆得开', () => {
    const decoder = new MllpFrameDecoder();
    const frames = decoder.push(`${frame('AAA')}${frame('BBB')}`);
    expect(frames.map((item) => item.payload)).toEqual(['AAA', 'BBB']);
    expect(frames.map((item) => item.index)).toEqual([1, 2]);
  });

  it('帧头之前有噪声：丢掉但计数，不当成数据', () => {
    const decoder = new MllpFrameDecoder();
    const frames = decoder.push(`PING\r\n${frame('AAA')}`);
    expect(frames).toHaveLength(1);
    expect(frames[0].payload).toBe('AAA');
    expect(decoder.dropped()).toBeGreaterThan(0);
  });

  it('连接断在半路：帧头在、帧尾不在 → 判截断并交出已收到的部分', () => {
    const decoder = new MllpFrameDecoder();
    decoder.push(`${MLLP_START_BLOCK}MSH|^~\\&|ABC`);
    const tail = decoder.end();
    expect(tail.truncated).toBe(true);
    expect(tail.payload).toContain('MSH');
  });

  it('连接断在没有帧头时：不算截断（只是噪声）', () => {
    const decoder = new MllpFrameDecoder();
    decoder.push('PING\r\n');
    expect(decoder.end().truncated).toBe(false);
  });
});

describe('MLLP 字节解码', () => {
  it('UTF-8 正文按 UTF-8 解', () => {
    const decoded = tryDecodeMllpBytes(Buffer.from('标本号 LAB202612091234', 'utf8'));
    expect(decoded?.encoding).toBe('utf-8');
    expect(decoded?.text).toContain('标本号');
  });

  it('GB18030 四字节生僻字：解成 gb18030，字解对、不带替换字符', () => {
    const decoded = tryDecodeMllpBytes(GB18030_BYTES);
    expect(decoded?.encoding).toBe('gb18030');
    expect(decoded?.text).not.toContain('�');
    expect(decoded?.text).toContain('\u{20000}');
  });

  it('解不开的字节：返回 null（不猜、不替换成乱码）', () => {
    expect(tryDecodeMllpBytes(Buffer.from([0xff, 0xfe, 0xfd, 0x81, 0x20, 0x41]))).toBeNull();
  });

  it('多字节字符被拆在两段 TCP 里：单段解不开，攒齐才解对', () => {
    const whole = GB18030_BYTES;
    // 24 字节 GBK 正文 + 四字节生僻字（U+20000）；在第 26 字节切开 → 生僻字只剩两个字节
    const cut = 26;
    expect(tryDecodeMllpBytes(whole.subarray(0, cut))).toBeNull();
    const decoded = tryDecodeMllpBytes(whole);
    expect(decoded?.encoding).toBe('gb18030');
    expect(decoded?.text).toContain('\u{20000}');
  });
});

describe('MLLP 监听参数（环境变量位）', () => {
  it('没配时走默认值 127.0.0.1:5157', () => {
    const options = mllpBindOptions({});
    expect(options.host).toBe('127.0.0.1');
    expect(options.port).toBe(5157);
    expect(options.defaulted).toBe(true);
    expect(options.notes).toEqual([]);
  });

  it('配了就用配的', () => {
    const options = mllpBindOptions({ MLLP_BIND_HOST: '127.0.0.1', MLLP_BIND_PORT: '6000' });
    expect(options.port).toBe(6000);
    expect(options.defaulted).toBe(false);
  });

  it('非本机地址：配置层兜底成 127.0.0.1 并留痕', () => {
    const options = mllpBindOptions({ MLLP_BIND_HOST: '0.0.0.0' });
    expect(options.host).toBe('127.0.0.1');
    expect(options.notes.join('；')).toContain('只允许本机地址');
  });
});

describe('MLLP 采集口：半截包拼接', () => {
  it('报文被拆成两段 TCP 数据：攒齐后出一条完整判定，来源可点回', async () => {
    const received: Array<{ control_id: string; specimen: string; count: number }> = [];
    const server = new MllpServer({
      port: 0,
      advance: (context) => {
        received.push({
          control_id: context.delivery.control_id,
          specimen: context.parsed.observations[0]?.specimen_no ?? '',
          count: context.delivery.observation_count,
        });
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      const framed = frame(messageWith('SP-MLLP-0001', 'MSG-M1'));
      const cut = Math.floor(framed.length / 2);

      socket.write(framed.slice(0, cut));
      await sleep(60);
      // 没收齐不吐半条
      expect(received).toHaveLength(0);

      socket.write(framed.slice(cut));
      await waitFor(() => received.length === 1);

      expect(received[0].control_id).toBe('MSG-M1');
      expect(received[0].specimen).toBe('SP-MLLP-0001');
      expect(received[0].count).toBe(1);
      expect(server.pendingCount()).toBe(0);
      socket.destroy();
    } finally {
      await server.stop();
    }
  });
});

describe('MLLP 采集口：帧截断', () => {
  it('收到帧头没收到帧尾就断开：报 MLLP_FRAME_TRUNCATED，这一帧不作数', async () => {
    const received: string[] = [];
    const events: string[] = [];
    const server = new MllpServer({
      port: 0,
      advance: (context) => {
        received.push(context.delivery.control_id);
      },
      onConnection: (event) => {
        events.push(`${event.type}:${event.close_reason ?? ''}`);
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(`${MLLP_START_BLOCK}MSH|^~\\&|AU6000|半截的报文`);
      await sleep(60);
      socket.destroy();

      await waitFor(() =>
        server
          .recordedErrors()
          .some((error) => error.error_code === MLLP_ERROR_CODES.FRAME_TRUNCATED),
      );

      const truncated = server
        .recordedErrors()
        .find((error) => error.error_code === MLLP_ERROR_CODES.FRAME_TRUNCATED);
      expect(truncated?.message).toContain('收到帧头没收到帧尾');
      // 半条报文绝不进流水线
      expect(received).toHaveLength(0);
      expect(server.pendingCount()).toBe(0);
      // 连接相位：断开且带原因
      await waitFor(() => events.includes('disconnected:frame_truncated'));
      expect(server.isConnected()).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('截断的帧在健康快照里计为丢帧', async () => {
    const server = new MllpServer({ port: 0, advance: () => {} });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(`${MLLP_START_BLOCK}MSH|^~\\&|半截`);
      await sleep(60);
      socket.destroy();
      await waitFor(() => server.healthSnapshot().frames_dropped === 1);
      expect(server.healthSnapshot().frames_dropped).toBe(1);
    } finally {
      await server.stop();
    }
  });
});

describe('MLLP 采集口：连接被拒', () => {
  it('端口已被占用：起监听时报 MLLP_PORT_IN_USE', async () => {
    const first = new MllpServer({ port: 0, advance: () => {} });
    const address = await first.start();

    try {
      const second = new MllpServer({ port: address.port, advance: () => {} });
      let caught: MllpError | null = null;
      try {
        await second.start();
      } catch (error) {
        caught = error as MllpError;
      }
      expect(caught).toBeInstanceOf(MllpError);
      expect(caught?.error_code).toBe(MLLP_ERROR_CODES.PORT_IN_USE);
      expect(caught?.message).toContain('已被占用');
    } finally {
      await first.stop();
    }
  });

  it('端口没人监听：探测返回 MLLP_CONNECTION_REFUSED，并说清是谁的锅', async () => {
    // 先占一个端口再放掉，得到一个确定没人监听的端口
    const temp = new MllpServer({ port: 0, advance: () => {} });
    const address = await temp.start();
    await temp.stop();

    const result = await probeMllpEndpoint('127.0.0.1', address.port, { timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(MLLP_ERROR_CODES.CONNECTION_REFUSED);
    expect(result.message).toContain('没人监听');
  });

  it('采集口起着的时候探测：连得上', async () => {
    const server = new MllpServer({ port: 0, advance: () => {} });
    const address = await server.start();
    try {
      const result = await probeMllpEndpoint('127.0.0.1', address.port, { timeoutMs: 1_000 });
      expect(result.ok).toBe(true);
      expect(result.error_code).toBeNull();
    } finally {
      await server.stop();
    }
  });
});

describe('MLLP 采集口：断线期间标本入队不丢，恢复后按序补传', () => {
  it('流水线接不住时标本进待补传队列；前置机重连后按到达顺序补传', async () => {
    const delivered: string[] = [];
    let pipelineUp = false;
    const server = new MllpServer({
      port: 0,
      advance: (context) => {
        if (!pipelineUp) throw new Error('流水线没起来');
        delivered.push(context.delivery.control_id);
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(frame(messageWith('SP-MLLP-0002', 'MSG-A')));
      socket.write(frame(messageWith('SP-MLLP-0003', 'MSG-B')));
      socket.write(frame(messageWith('SP-MLLP-0004', 'MSG-C')));

      await waitFor(() => server.pendingCount() === 3);
      expect(delivered).toHaveLength(0);

      // 断线：标本**不丢**，还留在待补传队列里
      socket.destroy();
      await waitFor(() => !server.isConnected());
      expect(server.pendingCount()).toBe(3);
      expect(server.pendingList().map((item) => item.parsed.message.controlId)).toEqual([
        'MSG-A',
        'MSG-B',
        'MSG-C',
      ]);

      // 恢复：前置机重连，流水线也好了 → 按序补传
      pipelineUp = true;
      const socket2 = await connectTo(address.port);
      await waitFor(() => delivered.length === 3);

      expect(delivered).toEqual(['MSG-A', 'MSG-B', 'MSG-C']);
      expect(server.pendingCount()).toBe(0);
      socket2.destroy();
    } finally {
      await server.stop();
    }
  });

  it('补传时一条失败就停下：后到的标本不越过先到的', async () => {
    const attempts: string[] = [];
    const failOn = 'MSG-B';
    // 第一阶段整条流水线都接不住（三条都进队列）；第二阶段只有 B 还是推不出去
    let pipelineUp = false;
    const server = new MllpServer({
      port: 0,
      advance: (context) => {
        attempts.push(context.delivery.control_id);
        if (!pipelineUp) throw new Error('流水线没起来');
        if (context.delivery.control_id === failOn) throw new Error('这一条还是推不出去');
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(frame(messageWith('SP-MLLP-0005', 'MSG-A')));
      socket.write(frame(messageWith('SP-MLLP-0006', 'MSG-B')));
      socket.write(frame(messageWith('SP-MLLP-0007', 'MSG-C')));
      await waitFor(() => server.pendingCount() === 3);
      socket.destroy();
      await waitFor(() => !server.isConnected());

      // 新连接触发补传：A 补成，B 失败 → 停下，C 不动
      pipelineUp = true;
      attempts.length = 0;
      const socket2 = await connectTo(address.port);
      await waitFor(() => attempts.includes('MSG-B'));
      await sleep(80);

      expect(attempts).toEqual(['MSG-A', 'MSG-B']);
      // 停下的那条与后面的都还在队列里
      expect(server.pendingCount()).toBe(2);
      expect(server.pendingList().map((item) => item.parsed.message.controlId)).toEqual([
        'MSG-B',
        'MSG-C',
      ]);
      socket2.destroy();
    } finally {
      await server.stop();
    }
  });

  it('待补传队列有上限：满了就拒收并报 MLLP_PENDING_OVERFLOW，不无限堆积', async () => {
    const server = new MllpServer({
      port: 0,
      maxPending: 1,
      advance: () => {
        throw new Error('流水线没起来');
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(frame(messageWith('SP-MLLP-0008', 'MSG-X')));
      socket.write(frame(messageWith('SP-MLLP-0009', 'MSG-Y')));
      await waitFor(() =>
        server
          .recordedErrors()
          .some((error) => error.error_code === MLLP_ERROR_CODES.PENDING_OVERFLOW),
      );
      expect(server.pendingCount()).toBe(1);
      socket.destroy();
    } finally {
      await server.stop();
    }
  });
});

describe('MLLP 采集口：绑定与失败留痕', () => {
  it('绑非本机地址直接拒绝（不等运行期才发现）', () => {
    let caught: MllpError | null = null;
    try {
      // eslint-disable-next-line no-new
      new MllpServer({ host: '0.0.0.0', port: 0, advance: () => {} });
    } catch (error) {
      caught = error as MllpError;
    }
    expect(caught).toBeInstanceOf(MllpError);
    expect(caught?.error_code).toBe(MLLP_ERROR_CODES.BIND_NOT_LOOPBACK);
    expect(caught?.message).toContain('只允许绑本机地址');
  });

  it('帧头前有噪声：报 MLLP_FRAME_MALFORMED，帧本身照收', async () => {
    const received: string[] = [];
    const server = new MllpServer({
      port: 0,
      advance: (context) => {
        received.push(context.delivery.control_id);
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(`PING\r\n${frame(messageWith('SP-MLLP-0010', 'MSG-N'))}`);
      await waitFor(() => received.length === 1);
      expect(
        server
          .recordedErrors()
          .some((error) => error.error_code === MLLP_ERROR_CODES.FRAME_MALFORMED),
      ).toBe(true);
      expect(received).toEqual(['MSG-N']);
      socket.destroy();
    } finally {
      await server.stop();
    }
  });

  it('帧完整但内容不是能读的报文：报 MLLP_PARSE_FAILED，不进流水线', async () => {
    const received: string[] = [];
    const server = new MllpServer({
      port: 0,
      advance: (context) => {
        received.push(context.delivery.control_id);
      },
    });
    const address = await server.start();

    try {
      const socket = await connectTo(address.port);
      socket.write(frame('NOT-HL7-AT-ALL'));
      await waitFor(() =>
        server
          .recordedErrors()
          .some((error) => error.error_code === MLLP_ERROR_CODES.PARSE_FAILED),
      );
      expect(received).toHaveLength(0);
      socket.destroy();
    } finally {
      await server.stop();
    }
  });

  it('错误码元信息齐全：每个码都有中文说明与归类', () => {
    for (const code of Object.values(MLLP_ERROR_CODES)) {
      const meta = MLLP_ERROR_CODE_META[code];
      expect(meta, `${code} 缺元信息`).toBeTruthy();
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.category.length).toBeGreaterThan(0);
    }
    expect(new Set(Object.values(MLLP_ERROR_CODES)).size).toBe(Object.keys(MLLP_ERROR_CODE_META).length);
  });
});

describe('MLLP 待补传队列（纯队列）', () => {
  it('先进先出：peek 不取出，shift 才出队', () => {
    const queue = new MllpPendingQueue();
    expect(queue.size).toBe(0);
    expect(queue.peek()).toBeUndefined();

    const base = {
      payload: 'x',
      parsed: {} as never,
      source: { source_kind: 'hl7' as const, source_ref: 'mllp://127.0.0.1', source_line_ref: 0 },
      received_at: '2026-12-09T09:41:00.000Z',
      connection_id: 'MLLP-1',
      frame_index: 1,
      encoding: 'utf-8' as const,
      queued_at: '2026-12-09T09:41:00.000Z',
    };
    queue.enqueue(base);
    queue.enqueue({ ...base, frame_index: 2 });
    expect(queue.size).toBe(2);
    expect(queue.peek()?.frame_index).toBe(1);
    expect(queue.size).toBe(2);
    expect(queue.shift()?.frame_index).toBe(1);
    expect(queue.size).toBe(1);
  });
});

describe('MLLP 连接健康快照（分钟桶）', () => {
  it('分钟桶截断到分钟（对齐源侧分钟级口径）', () => {
    expect(minuteBucket('2026-12-09T09:41:23.456Z')).toBe('2026-12-09T09:41:00.000Z');
    expect(minuteBucket('2026-12-09T09:41:59.999Z')).toBe('2026-12-09T09:41:00.000Z');
  });

  it('快照记连接次数、断开次数与丢帧数', async () => {
    const server = new MllpServer({ port: 0, advance: () => {} });
    const address = await server.start();
    try {
      const socket = await connectTo(address.port);
      await waitFor(() => server.isConnected());
      socket.write(frame(messageWith('SP-MLLP-0011', 'MSG-H')));
      await waitFor(() => server.healthSnapshot().frames_received === 1);
      socket.destroy();
      await waitFor(() => server.healthSnapshot().disconnect_count === 1);

      const snapshot = server.healthSnapshot();
      expect(snapshot.connection_count).toBe(1);
      expect(snapshot.disconnect_count).toBe(1);
      expect(snapshot.frames_received).toBe(1);
      expect(snapshot.observations_received).toBe(1);
      expect(snapshot.last_close_reason).toBe('client_closed');
      expect(snapshot.minute).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
      expect(server.healthHistory().length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });

  it('字节缓冲上限有界：解不开的坏流不会无限堆积', () => {
    expect(MLLP_MAX_BUFFER_BYTES).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});
