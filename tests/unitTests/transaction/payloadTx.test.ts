import { KwilSigner, NodeKwil } from '../../../src';
import { BytesEncodingStatus, PayloadType, SerializationType } from '../../../src/core/enums';
import { BaseTransaction, Txn } from '../../../src/core/tx';
import { txSignatureMessage } from '../../../src/transaction/payloadTx';
import { stringToBytes } from '../../../src/utils/serial';

// Every request goes through mockNode.handle; mockSent records each one.
const mockSent: { method: string; params: any }[] = [];
const mockNode: { handle: (method: string, params: any) => any } = { handle: () => ({}) };

jest.mock('axios', () => ({
  create: jest.fn(() => ({
    post: jest.fn(async (_url: string, body: any) => {
      mockSent.push({ method: body.method, params: body.params });
      return {
        status: 200,
        data: { jsonrpc: '2.0', id: 1, result: mockNode.handle(body.method, body.params) },
        headers: {},
      };
    }),
    get: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  })),
}));

// Golden vector shared with kwil-db (core/types) and the other SDKs.
const GOLDEN_DESCRIPTION = 'TN SDK - Executing method on stream: eth_usdc_bridge_tokens';
const GOLDEN_PAYLOAD = 'tn-golden-payload';
const GOLDEN_CHAIN_ID = 'tn-v2.1';
const GOLDEN_NONCE = 12;
const GOLDEN_CONCAT_LINE =
  'TN SDK - Executing method on stream: eth_usdc_bridge_tokens | PayloadType: execute | PayloadDigest: 9edeb643bf00126a3774bb03e45fcbfdfd1955f4 | Fee: 0 | Nonce: 12 | Kwil Chain ID: tn-v2.1';
const GOLDEN_CONCAT =
  'TN SDK - Executing method on stream: eth_usdc_bridge_tokens\n' +
  '\n' +
  'PayloadType: execute\n' +
  'PayloadDigest: 9edeb643bf00126a3774bb03e45fcbfdfd1955f4\n' +
  'Fee: 0\n' +
  'Nonce: 12\n' +
  '\n' +
  'Kwil Chain ID: tn-v2.1\n';

function goldenTx(
  serialization: SerializationType,
  chainId = GOLDEN_CHAIN_ID
): BaseTransaction<BytesEncodingStatus.UINT8_ENCODED> {
  return Txn.create<BytesEncodingStatus.UINT8_ENCODED>((tx) => {
    tx.body.payload = stringToBytes(GOLDEN_PAYLOAD);
    tx.body.type = PayloadType.EXECUTE_ACTION;
    tx.body.fee = BigInt(0);
    tx.body.nonce = GOLDEN_NONCE;
    tx.body.chain_id = chainId;
    tx.serialization = serialization;
  });
}

describe('default serialization', () => {
  it("builds a transaction that names no serialization as 'concat_line'", () => {
    expect(Txn.create(() => {}).serialization).toBe(SerializationType.SIGNED_MSG_CONCAT_LINE);
    expect(new BaseTransaction().serialization).toBe(SerializationType.SIGNED_MSG_CONCAT_LINE);
  });
});

describe('txSignatureMessage', () => {
  it('signs the golden vector as one line for concat_line', () => {
    const msg = txSignatureMessage(
      goldenTx(SerializationType.SIGNED_MSG_CONCAT_LINE),
      GOLDEN_DESCRIPTION
    );
    expect(msg).toBe(GOLDEN_CONCAT_LINE);
    expect(Array.from(stringToBytes(msg)).every((b) => b >= 0x20 && b <= 0x7e)).toBe(true);
  });

  it('signs an empty concat_line description with the leading space kwil-db renders', () => {
    const msg = txSignatureMessage(goldenTx(SerializationType.SIGNED_MSG_CONCAT_LINE), '');
    expect(msg).toBe(
      ' | PayloadType: execute | PayloadDigest: 9edeb643bf00126a3774bb03e45fcbfdfd1955f4 | Fee: 0 | Nonce: 12 | Kwil Chain ID: tn-v2.1'
    );
  });

  it('keeps the concat message unchanged', () => {
    const msg = txSignatureMessage(
      goldenTx(SerializationType.SIGNED_MSG_CONCAT),
      GOLDEN_DESCRIPTION
    );
    expect(msg).toBe(GOLDEN_CONCAT);
  });

  it('still signs a concat description that has a line break', () => {
    const msg = txSignatureMessage(goldenTx(SerializationType.SIGNED_MSG_CONCAT), 'a\nb');
    expect(msg.startsWith('a\nb\n\nPayloadType: execute\n')).toBe(true);
  });

  it.each([
    ['a line feed', 'line one\nline two', 'byte 0x0a at offset 8'],
    ['a carriage return', 'line one\rline two', 'byte 0x0d at offset 8'],
    ['a tab', 'a\tb', 'byte 0x09 at offset 1'],
    ['a null byte', 'a\u0000b', 'byte 0x00 at offset 1'],
    ['DEL', 'a\u007fb', 'byte 0x7f at offset 1'],
    ['a non-ASCII character', 'café', 'byte 0xc3 at offset 3'],
  ])('refuses a concat_line description with %s', (_name, description, detail) => {
    expect(() =>
      txSignatureMessage(goldenTx(SerializationType.SIGNED_MSG_CONCAT_LINE), description)
    ).toThrow(`cannot sign as concat_line: ${detail} is not printable ASCII`);
  });

  it('refuses a concat_line chain ID outside printable ASCII', () => {
    expect(() =>
      txSignatureMessage(
        goldenTx(SerializationType.SIGNED_MSG_CONCAT_LINE, 'tn\nv2'),
        GOLDEN_DESCRIPTION
      )
    ).toThrow('cannot sign as concat_line');
  });

  it('refuses a serialization it cannot build', () => {
    expect(() =>
      txSignatureMessage(goldenTx(SerializationType.SIGNED_MSG_EIP712), GOLDEN_DESCRIPTION)
    ).toThrow("cannot sign a transaction with serialization 'eip712'");
  });
});

describe('serialization client option', () => {
  const identifier = '0x' + '11'.repeat(20);
  let signed: string[];
  let signer: KwilSigner;

  beforeEach(() => {
    mockSent.length = 0;
    signed = [];
    signer = new KwilSigner(
      async (msg: Uint8Array) => {
        signed.push(new TextDecoder().decode(msg));
        return new Uint8Array(65);
      },
      identifier,
      'secp256k1'
    );
    mockNode.handle = (method: string) => {
      switch (method) {
        case 'user.health':
          return { mode: 'open' };
        case 'user.estimate_price':
          return { price: '0' };
        case 'user.account':
          return {
            id: { identifier, key_type: 'secp256k1' },
            balance: '0',
            nonce: GOLDEN_NONCE - 1,
          };
        case 'user.broadcast':
          return { tx_hash: Buffer.alloc(32).toString('base64') };
        default:
          throw new Error(`unexpected request ${method}`);
      }
    };
  });

  const sends: [string, (kwil: NodeKwil) => Promise<unknown>][] = [
    [
      'execute',
      (kwil) =>
        kwil.execute({ namespace: 'main', name: 'act', inputs: [['x']], description: 'd' }, signer),
    ],
    ['execSql', (kwil) => kwil.execSql('INSERT INTO t VALUES (1)', {}, signer)],
    [
      'maaExec',
      (kwil) =>
        kwil.maaExec(
          { maaAddress: '0x' + '22'.repeat(20), action: 'act', inputs: ['x'], description: 'd' },
          signer
        ),
    ],
    [
      'funder.transfer',
      (kwil) =>
        kwil.funder.transfer(
          { to: '0x' + '33'.repeat(20), amount: BigInt(1), description: 'd' },
          signer
        ),
    ],
  ];

  function broadcastSerialization(): string {
    const broadcasts = mockSent.filter((r) => r.method === 'user.broadcast');
    expect(broadcasts).toHaveLength(1);
    return broadcasts[0].params.tx.serialization;
  }

  it.each(sends)("%s signs one line and sends 'concat_line' by default", async (_name, send) => {
    const kwil = new NodeKwil({ kwilProvider: 'http://node.example', chainId: GOLDEN_CHAIN_ID });
    await send(kwil);

    expect(broadcastSerialization()).toBe('concat_line');
    expect(signed).toHaveLength(1);
    expect(signed[0]).not.toContain('\n');
    expect(signed[0]).toMatch(
      new RegExp(
        ` \\| PayloadType: \\w+ \\| PayloadDigest: [0-9a-f]{40} \\| Fee: 0 \\| Nonce: ${GOLDEN_NONCE} \\| Kwil Chain ID: ${GOLDEN_CHAIN_ID}$`
      )
    );
  });

  it.each(sends)("%s signs several lines and sends 'concat' when chosen", async (_name, send) => {
    const kwil = new NodeKwil({
      kwilProvider: 'http://node.example',
      chainId: GOLDEN_CHAIN_ID,
      serialization: 'concat',
    });
    await send(kwil);

    expect(broadcastSerialization()).toBe('concat');
    expect(signed).toHaveLength(1);
    expect(signed[0]).toContain('\n\nPayloadType: ');
    expect(signed[0].endsWith(`\n\nKwil Chain ID: ${GOLDEN_CHAIN_ID}\n`)).toBe(true);
  });

  it('refuses before signing when a description has a line break, by default', async () => {
    const kwil = new NodeKwil({ kwilProvider: 'http://node.example', chainId: GOLDEN_CHAIN_ID });

    await expect(
      kwil.funder.transfer(
        { to: '0x' + '33'.repeat(20), amount: BigInt(1), description: 'two\nlines' },
        signer
      )
    ).rejects.toThrow('cannot sign as concat_line: byte 0x0a at offset 3');
    // refused before the signer is asked and before anything is broadcast
    expect(signed).toHaveLength(0);
    expect(mockSent.filter((r) => r.method === 'user.broadcast')).toHaveLength(0);
  });
});
