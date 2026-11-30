import { unwrap } from '../client/intern';
import { Kwil } from '../client/kwil';
import { SignerSupplier } from '../core/signature';
import {
  BytesEncodingStatus,
  EnvironmentType,
  PayloadType,
  SerializationType,
} from '../core/enums';
import { AllPayloads } from '../core/payload';
import { AnySignatureType, executeSign, SignatureType } from '../core/signature';
import { BaseTransaction, Transaction, Txn } from '../core/tx';
import { base64ToBytes, bytesToBase64 } from '../utils/base64';
import { sha256BytesToBytes } from '../utils/crypto';
import { objects } from '../utils/objects';
import { bytesToHex, stringToBytes } from '../utils/serial';
import { strings } from '../utils/strings';
import {
  encodeActionExecution,
  encodeMAAExec,
  encodeRawStatement,
  encodeTransfer,
} from '../utils/kwilEncoding';

export interface PayloadTxOptions {
  payload: AllPayloads;
  payloadType: PayloadType;
  signer: SignerSupplier;
  identifier: Uint8Array;
  signatureType: AnySignatureType;
  chainId: string;
  description: string;
  nonce?: number;
  serialization?: SerializationType;
}

/**
 * The serialization a transaction is signed with when the client config names none.
 */
export const DEFAULT_TX_SERIALIZATION = SerializationType.SIGNED_MSG_CONCAT;

/**
 * Builds the text a transaction is signed as, for the transaction's serialization. It must match
 * kwil-db's TransactionBody.SerializeMsg byte for byte, or the node refuses the signature.
 *
 * @param {BaseTransaction} tx - The transaction, with its payload as bytes.
 * @param {string} description - The description shown at the start of the message.
 * @returns {string} - The message to sign.
 * @throws {Error} - If the serialization is not 'concat' or 'concat_line', or if a 'concat_line'
 * message has a byte outside printable ASCII (0x20 to 0x7e).
 */
export function txSignatureMessage(
  tx: BaseTransaction<BytesEncodingStatus.UINT8_ENCODED>,
  description: string
): string {
  // the digest is the first 20 bytes of the sha256 hash of the encoded payload
  const digest = sha256BytesToBytes(tx.body.payload as Uint8Array).subarray(0, 20);
  const digestHex = bytesToHex(digest);

  switch (tx.serialization) {
    case SerializationType.SIGNED_MSG_CONCAT:
      /**
       * the signature message cannot have any preceding or succeeding white space. Must be exact length as server expects it
       */
      return `${description}

PayloadType: ${tx.body.type}
PayloadDigest: ${digestHex}
Fee: ${tx.body.fee}
Nonce: ${tx.body.nonce}

Kwil Chain ID: ${tx.body.chain_id}
`;

    case SerializationType.SIGNED_MSG_CONCAT_LINE: {
      const msg =
        `${description} | PayloadType: ${tx.body.type} | PayloadDigest: ${digestHex}` +
        ` | Fee: ${tx.body.fee} | Nonce: ${tx.body.nonce} | Kwil Chain ID: ${tx.body.chain_id}`;

      // the node refuses a concat_line message with any byte outside printable ASCII
      const bytes = stringToBytes(msg);
      const at = bytes.findIndex((b) => b < 0x20 || b > 0x7e);
      if (at !== -1) {
        const byteHex = bytes[at].toString(16).padStart(2, '0');
        throw new Error(
          `cannot sign as concat_line: byte 0x${byteHex} at offset ${at} is not printable ASCII (0x20 to 0x7e). ` +
            'Use printable ASCII only in the description and chain ID.'
        );
      }
      return msg;
    }

    default:
      throw new Error(`cannot sign a transaction with serialization '${tx.serialization}'.`);
  }
}

/**
 * `Payload` class creates a transaction and call payloads that can be sent over GRPC.
 */
export class PayloadTx<T extends EnvironmentType> {
  public kwil: Kwil<T>;
  public payload: AllPayloads;
  public payloadType: PayloadType;
  public signer: SignerSupplier;
  public identifier: Uint8Array;
  public signatureType: AnySignatureType;
  public chainId: string;
  public description: string;
  public nonce?: number;
  public serialization: SerializationType;

  /**
   * Initializes a new `Payload` instance.
   *
   * @param {Kwil} kwil - The Kwil client, used to call higher-level methods on the Kwil class.
   */
  constructor(kwil: Kwil<T>, options: PayloadTxOptions) {
    this.kwil = objects.requireNonNil(
      kwil,
      'Client is required for TxnBuilder. Please pass a valid Kwil client. This is an internal error, please create an issue.'
    );
    this.payload = objects.requireNonNil(
      options.payload,
      'Payload is required for TxnBuilder. Please pass a valid payload.'
    );

    // Validate optional parameters if passed into Payload Txn Builder
    objects.validateOptionalFields(options, [
      'payloadType',
      'signer',
      'identifier',
      'signatureType',
      'chainId',
      'description',
      'nonce',
    ]);

    this.payloadType = options.payloadType;
    this.signer = options.signer;
    this.identifier = options.identifier;
    this.signatureType = options.signatureType;
    this.chainId = options.chainId;
    this.description = options.description;
    this.nonce = options.nonce;
    this.serialization = options.serialization ?? DEFAULT_TX_SERIALIZATION;
  }

  /**
   * Static factory method to create a new Payload instance.
   *
   * @param kwil - The Kwil client.
   * @param options - The options to configure the Payload instance.
   */
  static createTx<T extends EnvironmentType>(
    kwil: Kwil<T>,
    options: PayloadTxOptions
  ): PayloadTx<T> {
    return new PayloadTx<T>(kwil, options);
  }

  /**
   * Build the payload structure for a transaction.
   */
  async buildTx(): Promise<Transaction> {
    // ensure required fields are not null or undefined
    const { signer, payloadType, identifier, signatureType, chainId } = objects.validateFields(
      {
        signer: this.signer,
        payloadType: this.payloadType,
        identifier: this.identifier,
        signatureType: this.signatureType,
        chainId: this.chainId,
      },
      (fieldName: string) => `${fieldName} is required to build a transaction.`
    );

    // create transaction payload for estimating cost. Set the Tx bytes type to base64 encoded because we need to make GRPC estimate cost request.
    const preEstTxn = Txn.create<BytesEncodingStatus.BASE64_ENCODED>((tx) => {
      // Encode the payload depending on the payload type
      tx.body.payload = this.encodePayload(this.payloadType, this.payload);
      tx.body.type = payloadType;
      tx.sender = bytesToHex(identifier);
      tx.serialization = this.serialization;
    });

    // estimate the cost of the transaction with the estimateCost symbol from the client
    const cost = await unwrap(this.kwil)(preEstTxn);

    // retrieve the account for the nonce, if one is provided
    let nonce = this.nonce;

    // if no nonce is provided, retrieve the nonce from the account
    if (!this.nonce) {
      const acct = await this.kwil.getAccount(identifier);

      nonce =
        Number(
          objects.requireNonNil(
            acct.data?.nonce,
            'something went wrong retrieving your account nonce.'
          )
        ) + 1;
    }

    const encodedPayload = objects.requireNonNil(
      preEstTxn.body.payload,
      'encoded payload is null. This is likely an internal error, please create an issue.'
    );

    // add the nonce and fee to the transaction. Set the tx bytes back to uint8 so we can do the signature.
    const postEstTxn = Txn.copy<BytesEncodingStatus.UINT8_ENCODED>(preEstTxn, (tx) => {
      tx.body.payload = base64ToBytes(encodedPayload);
      tx.body.fee = BigInt(
        strings.requireNonNil(
          cost.data,
          'something went wrong estimating the cost of your transaction.'
        )
      );
      tx.body.nonce = objects.requireNonNil(
        nonce,
        'something went wrong retrieving your account nonce.'
      );
      tx.body.chain_id = chainId;
    });

    // check that a valid signature is used
    if (this.signatureType === SignatureType.SIGNATURE_TYPE_INVALID) {
      throw new Error('Signature type is invalid.');
    }

    // sign the transaction
    return PayloadTx.signTx(postEstTxn, signer, identifier, signatureType, this.description!);
  }

  /**
   * Signs the payload of a transaction / request to the broadcast GRPC endpoint.
   *
   * @param {BaseTransaction} tx - The transaction to sign, signed as the text its serialization names. See {@link BaseTransaction} for more information.
   * @param {SignerSupplier} signer - The signer to be used to sign the transaction.
   * @param {Uint8Array} identifier - The identifier (e.g. wallet address, public key, etc) for the signature, represented as bytes.
   * @param {AnySignatureType} signatureType - The signature type being used. See {@link SignatureType} for more information.
   * @param {string} description - The description to be included in the signature.
   * @returns {BaseTransaction} - A promise that resolves to the signed transaction.
   * @throws {Error} - If the the signer is not an Ethers Signer or a function that accepts and returns a Uint8Array.
   */
  private static async signTx(
    tx: BaseTransaction<BytesEncodingStatus.UINT8_ENCODED>,
    signer: SignerSupplier,
    identifier: Uint8Array,
    signatureType: AnySignatureType,
    description: string
  ): Promise<Transaction> {
    // create the signature message for the transaction's serialization
    const serialization = tx.serialization;
    const signatureMessage = txSignatureMessage(tx, description);

    // sign the above message
    const signedMessage = await executeSign(stringToBytes(signatureMessage), signer, signatureType);

    const encodedPayload = objects.requireNonNil(
      tx.body.payload,
      'encoded payload is null. This is likely an internal error, please create an issue.'
    );

    // copy the transaction and add the signature
    return Txn.copy<BytesEncodingStatus.BASE64_ENCODED>(tx, (newTx) => {
      newTx.signature = {
        // bytes must be base64 encoded for transport over GRPC
        sig: bytesToBase64(signedMessage),
        type: signatureType.toString(),
      };
      newTx.body = {
        desc: description,
        payload: bytesToBase64(encodedPayload),
        type: newTx.body.type,
        fee: newTx.body.fee?.toString() || '',
        nonce: newTx.body.nonce,
        chain_id: newTx.body.chain_id,
      };
      // bytes must be base64 encoded for transport over GRPC
      newTx.sender = bytesToHex(identifier);
      newTx.serialization = serialization;
    });
  }

  private encodePayload(payloadType: PayloadType, payload: AllPayloads): string {
    switch (payloadType) {
      case PayloadType.EXECUTE_ACTION:
        // 'dbid' distinguishes an action payload from a MAAExecPayload, which also has action/arguments.
        if (!('dbid' in payload && 'action' in payload && 'arguments' in payload)) {
          throw new Error('Invalid payload type for EXECUTE_ACTION');
        }
        return encodeActionExecution(payload);

      case PayloadType.TRANSFER:
        if (!('to' in payload && 'amount' in payload)) {
          throw new Error('Invalid payload type for TRANSFER');
        }
        return encodeTransfer(payload);

      case PayloadType.RAW_STATEMENT:
        if (!('statement' in payload && 'parameters' in payload)) {
          throw new Error('Invalid payload type for RAW_STATEMENT');
        }
        return encodeRawStatement(payload);

      case PayloadType.MAA_EXEC:
        if (!('maaAddress' in payload && 'action' in payload)) {
          throw new Error('Invalid payload type for MAA_EXEC');
        }
        return encodeMAAExec(payload);

      default:
        throw new Error(`Unsupported payload type: ${payloadType}`);
    }
  }
}
