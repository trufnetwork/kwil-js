import Client from '../api_client/client';
import { KwilConfig } from '../api_client/config';
import { GenericResponse } from '../core/resreq';
import { Database, DeployBody, DropBody } from '../core/database';
import { TxReceipt } from '../core/tx';
import { Account, BlockHeader, ChainInfo, ChainInfoOpts, DatasetInfo } from '../core/network';
import { TxInfoReceipt } from '../core/txQuery';
import {
  AuthenticationMode,
  AuthErrorCodes,
  BroadcastSyncType,
  EnvironmentType,
  PayloadType,
  SerializationType,
} from '../core/enums';
import { ActionBody, CallBody, isNamedParam, MAAExecBody, NamedParams, PositionalParams, transformActionInput } from '../core/action';
import { KwilSigner } from '../core/kwilSigner';
import { wrap } from './intern';
import { Funder } from '../funder/funder';
import { Auth } from '../auth/auth';
import { Action } from '../transaction/action';
import { Message, MsgReceipt } from '../core/message';
import { AuthBody } from '../core/signature';
import { AuthSuccess, sessionTokenKey } from '../core/auth';
import { CallClientResponse } from '../core/message';
import { isNetworkError, isUnanswered } from '../api_client/api';
import { SelectQueryRequest } from '../core/jsonrpc';
import { encodeParameters, encodeRawStatementParameters, formatEncodedValue } from '../utils/parameterEncoding';
import { generateDBID } from '../utils/dbid';
import { Base64String, HexString, QueryParams } from '../utils/types';
import { PayloadTx } from '../transaction/payloadTx';
import { MAAExecPayload, RawStatementPayload } from '../core/payload';
import { resolveNamespace, validateNamespace } from '../utils/namespace';
import { inferKeyType } from '../utils/keys';
import { bytesToHex, hexToBytes } from '../utils/serial';
import { LRUCache } from 'lru-cache';

/**
 * The main class for interacting with the Kwil network.
 */

export abstract class Kwil<T extends EnvironmentType> extends Client {
  protected readonly chainId: string;
  private readonly autoAuthenticate: boolean;
  // the text transactions are signed as; undefined signs with the default
  private readonly serialization?: SerializationType;

  public funder: Funder<T>;
  public auth: Auth<T>;

  private authMode?: string; // To store the mode on the class for subsequent requests

  // gateway sign-ins in progress, one per signer, shared by calls that need one at the same time
  private readonly pendingKGWAuth = new Map<string, Promise<GenericResponse<AuthSuccess<T>>>>();

  private actionsCache: LRUCache<string, Object[]>;

  protected constructor(opts: KwilConfig) {
    super(opts);

    // set chainId
    this.chainId = opts.chainId;

    this.autoAuthenticate = opts.autoAuthenticate ?? true;

    this.serialization = opts.serialization as SerializationType | undefined;

    // create cache
    this.actionsCache = new LRUCache<string, Object[]>({
      max: 500,
      ttl: 24 * 1000 * 60 * 60, // 1 day TTL
    });

    // create funder
    this.funder = new Funder<T>(
      this,
      {
        broadcastClient: this.broadcastClient.bind(this),
      },
      this.chainId,
      this.serialization
    );

    // create authenticate
    this.auth = new Auth<T>(
      {
        getAuthenticateClient: this.getAuthenticateClient.bind(this),
        postAuthenticateClient: this.postAuthenticateClient.bind(this),
        challengeClient: this.challengeClient.bind(this),
        logoutClient: this.logoutClient.bind(this),
      },
      this.config.kwilProvider,
      this.chainId
    );

    //create a wrapped symbol of estimateCost method
    wrap(this, this.estimateCostClient.bind(this));
  }

  /**
   * Retrieves the actions in a database given its namespace.
   *
   * @param namespace - The namespace of the actions to retrieve.
   * @returns A promise that resolves to the actions in the database.
   */
  public async getActions(namespace: string): Promise<GenericResponse<Object[]>> {
    if (!validateNamespace(namespace)) {
      throw new Error('Please provide a valid namespace');
    }

    // Check cache first
    const cached = this.actionsCache.get(namespace);
    if (cached !== undefined) {
      return {
        status: 200,
        data: cached,
      } as GenericResponse<Object[]>;
    }

    // Fetch from database
    const response = await this.selectQuery(
      'SELECT * FROM info.actions WHERE namespace = $namespace',
      { $namespace: namespace }
    );

    // Cache successful responses
    if (response.data) {
      this.actionsCache.set(namespace, response.data);
    }

    return response;
  }

  /**
   * Retrieves an account using the owner's Ethereum wallet address.
   *
   * @param owner - The owner's identifier (e.g. Ethereum wallet address or ED25119 keys). Ethereum addresses and ED25519 public keys can be passed as a hex string (0x123...) or as bytes (Uint8Array).
   * @returns A promise that resolves to an Account object. The account object includes the account's id, balance, and nonce.
   */
  public async getAccount(owner: string | Uint8Array, keyType?: string): Promise<GenericResponse<Account>> {
    if (!keyType) {
      keyType = inferKeyType(owner);
    }

    if(owner instanceof Uint8Array) {
      owner = bytesToHex(owner);
    }

    return await this.getAccountClient({
      identifier: owner,
      key_type: keyType,
    });
  }

  /**
   * Executes a transaction on a Kwil network. These are mutative actions that must be mined on the Kwil network's blockchain.
   *
   * @param actionBody - The body of the action to send. This should use the `ActionBody` interface.
   * @param kwilSigner - The signer for the action transactions.
   * @param synchronous - (optional) If true, the broadcast will wait for the transaction to be mined before returning. If false, the broadcast will return the transaction hash immediately, regardless of if the transaction is successful. Defaults to false.
   * @returns A promise that resolves to the receipt of the transaction.
   */
  public async execute(
    actionBody: ActionBody,
    kwilSigner: KwilSigner,
    synchronous?: boolean
  ): Promise<GenericResponse<TxReceipt>> {
    if (!actionBody.name) {
      throw new Error('name is required in actionBody');
    }

    // Ensure auth mode is set
    await this.ensureAuthenticationMode();

    const namespace = resolveNamespace(actionBody);

    // ActionInput[] has been deprecated.
    // This transforms the ActionInput[] into NamedInput[] to support legacy ActionInput[]
    let inputs: NamedParams[] | PositionalParams[] = [];
    if (actionBody.inputs && transformActionInput.isActionInputArray(actionBody.inputs)) {
      inputs = transformActionInput.toNamedParams(actionBody.inputs);
    } else {
      inputs = actionBody.inputs || [];
    }


    
    // else if (actionBody.inputs && transformPositionalParam.isPositionalParams(actionBody.inputs)) {
    //   // handle positional parameters
    //   inputs = transformPositionalParam.toNamedParams(actionBody.inputs); 
    // } else {
    //   // If the inputs are not an ActionInput[] or PositionalParam[], we assume they are NamedParams[]
    //   inputs = actionBody.inputs || [];
    // }

    let tx = Action.createTx(this, {
      namespace,
      actionName: actionBody.name.toLowerCase(),
      description: actionBody.description || '',
      identifier: kwilSigner.identifier,
      chainId: this.chainId,
      signer: kwilSigner.signer,
      signatureType: kwilSigner.signatureType,
      nonce: actionBody.nonce,
      actionInputs: inputs,
      types: actionBody.types,
      serialization: this.serialization,
    });

    const transaction = await tx.buildTx(this.authMode === AuthenticationMode.PRIVATE);

    return await this.broadcastClient(
      transaction,
      synchronous ? BroadcastSyncType.COMMIT : BroadcastSyncType.SYNC
    );
  }

  /**
   * Performs a read-only SELECT query on a database.
   * This operation does not modify state.
   *
   * @param query - The SELECT query to execute
   * @param params - Optional array of parameters to bind to the query ($1, $2, etc.)
   * @returns Promise resolving to query results
   */
  public async selectQuery<T extends Object>(query: string, params?: QueryParams): Promise<GenericResponse<T[]>>;
  /**
   * @deprecated Use selectQuery(query, params?) instead. This method will be removed in next major version.
   */
  public async selectQuery(dbid: string, query: string): Promise<GenericResponse<Object[]>>;
  public async selectQuery(
    query: string,
    params?: QueryParams | string
  ): Promise<GenericResponse<Object[]>> {
    // If params is a string, we're using the legacy method call
    if (typeof params === 'string') {
      return this.legacySelectQuery(query, params);
    }

    const encodedParams = encodeParameters(params || {});

    const q: SelectQueryRequest = {
      query,
      params: encodedParams,
    };

    return await this.selectQueryClient(q);
  }

  private async legacySelectQuery(dbid: string, query: string): Promise<GenericResponse<Object[]>> {
    console.warn(
      'WARNING: selectQuery(dbid, query) is deprecated and will be removed in the next major version. Use selectQuery(query, params?) instead.'
    );

    const q: SelectQueryRequest = {
      query: `{${dbid}}${query}`, // Append the dbid to the query to set the namespace
      params: {},
    };

    return await this.selectQueryClient(q);
  }

  /**
   * Executes a mutative SQL query (INSERT, UPDATE, DELETE) on a database.
   *
   * @param query - The SQL query to execute, including the database identifier in curly braces.
   *               Use parameterized queries with @paramName placeholders for better security (recommended):
   *               '{dbname}INSERT INTO users (name) VALUES (@name)'
   *
   *               Raw queries are possible but discouraged:
   *               '{dbname}INSERT INTO users (name) VALUES ('john')'
   *
   * @param params - Object containing named parameters to bind to the query. Parameters are referenced
   *                using @paramName syntax in the query.
   * @param kwilSigner - Required signer for executing mutative queries
   * @param synchronous - (optional) If true, waits for transaction to be mined
   *
   * @example
   * // Insert with parameters
   * await kwil.execSql(
   *   '{mydb}INSERT INTO users (name, email) VALUES ($name, $email)',
   *   { $name: 'John', $email: 'john@example.com' },
   *   signer
   * );
   *
   * // Update with parameters
   * await kwil.execSql(
   *   '{mydb}UPDATE users SET status = $status WHERE id = $id',
   *   { $status: 'active', $id: 123 },
   *   signer
   * );
   *
   * // Delete with parameters
   * await kwil.execSql(
   *   '{mydb}DELETE FROM users WHERE id = $id',
   *   { $id: 123 },
   *   signer
   * );
   *
   * @returns Promise resolving to transaction receipt
   */

  public async execSql(
    query: string,
    params: QueryParams,
    signer: KwilSigner,
    synchronous?: boolean
  ): Promise<GenericResponse<TxReceipt>> {
    const encodedParams = encodeRawStatementParameters(params);

    const rawStatementPayload: RawStatementPayload = {
      statement: query,
      parameters: encodedParams,
    };

    const transaction = await PayloadTx.createTx(this, {
      chainId: this.chainId,
      description: `Performing a mutative query`,
      payload: rawStatementPayload,
      payloadType: PayloadType.RAW_STATEMENT,
      identifier: signer.identifier,
      signer: signer.signer,
      signatureType: signer.signatureType,
      serialization: this.serialization,
    }).buildTx();

    return await this.broadcastClient(
      transaction,
      synchronous ? BroadcastSyncType.COMMIT : BroadcastSyncType.SYNC
    );
  }

  /**
   * Runs a single inner action AS an agent wallet — a `maa_exec` transaction (Modular Agent
   * Addresses). The signer must be the wallet's restricted agent or its unrestricted owner; the node
   * looks up the rule bound to the wallet, enforces the allow-list for the signer's role, and
   * re-enters the engine with `@caller` rewritten to the wallet. This is a distinct transaction
   * payload, not an action call, so it does not validate against the action schema before broadcast.
   *
   * @param maaExecBody - The agent-wallet address, the inner action, and its positional inputs.
   * @param signer - The component key (restricted agent or unrestricted owner) that signs the tx.
   * @param synchronous - When true, waits for the tx to be included in a block before resolving.
   * @returns Promise resolving to the transaction receipt.
   */
  public async maaExec(
    maaExecBody: MAAExecBody,
    signer: KwilSigner,
    synchronous?: boolean
  ): Promise<GenericResponse<TxReceipt>> {
    if (!maaExecBody.action) {
      throw new Error('action is required in maaExecBody');
    }

    const maaAddress =
      typeof maaExecBody.maaAddress === 'string'
        ? hexToBytes(maaExecBody.maaAddress)
        : maaExecBody.maaAddress;

    if (maaAddress.length !== 20) {
      throw new Error(`maaAddress must be 20 bytes, got ${maaAddress.length}`);
    }

    const inputs = maaExecBody.inputs ?? [];
    const types = maaExecBody.types;
    const encodedArguments = inputs.map((value, i) => formatEncodedValue(value, types?.[i]));

    const payload: MAAExecPayload = {
      maaAddress,
      // mirror the node's empty-namespace normalization
      namespace: maaExecBody.namespace || 'main',
      action: maaExecBody.action,
      arguments: encodedArguments,
    };

    const transaction = await PayloadTx.createTx(this, {
      chainId: this.chainId,
      description:
        maaExecBody.description || `Executing agent-wallet action: ${maaExecBody.action}`,
      payload,
      payloadType: PayloadType.MAA_EXEC,
      identifier: signer.identifier,
      signer: signer.signer,
      signatureType: signer.signatureType,
      nonce: maaExecBody.nonce,
      serialization: this.serialization,
    }).buildTx();

    return await this.broadcastClient(
      transaction,
      synchronous ? BroadcastSyncType.COMMIT : BroadcastSyncType.SYNC
    );
  }

  /**
   * Retrieves information about a transaction given its hash.
   *
   * @param hash - The `tx_hash` of the transaction.
   * @returns A promise that resolves to the transaction info receipt.
   */
  public async txInfo(hash: string): Promise<GenericResponse<TxInfoReceipt>> {
    return await this.txInfoClient(hash);
  }

  /**
   * Retrieves the chain id, block height, and latest block hash of the configured network.
   *
   * Will log a warning if the returned chain id does not match the configured chain id.
   *
   * @param {ChainInfoOpts} opts - Options for the chain info request.
   * @returns {ChainInfo} - A promise that resolves to the chain info.
   */
  public async chainInfo(opts?: ChainInfoOpts): Promise<GenericResponse<ChainInfo>> {
    const info = await this.chainInfoClient();

    if (!opts?.disableWarning && info.data?.chain_id !== this.chainId) {
      console.warn(
        `WARNING: Chain ID mismatch. Expected ${info.data?.chain_id}, got ${this.chainId}`
      );
    }

    return info;
  }

  /**
   * Retrieves the header of the block at the given height, including its
   * timestamp as `stampMs` (unix epoch milliseconds).
   *
   * The time is read directly from the node's block header, so it is available
   * for any block the node still retains — including the newest tip block —
   * without depending on the indexer. Rejects if the node no longer retains the
   * block (e.g. pruned below its state-sync cutoff) or has the chain RPC service
   * disabled.
   *
   * @param height - The block height to retrieve the header for.
   * @returns {BlockHeader} - A promise that resolves to the block header.
   */
  public async blockHeader(height: number): Promise<GenericResponse<BlockHeader>> {
    return await this.blockHeaderClient(height);
  }

  /**
   * Pings the server and gets a response.
   *
   * @returns A promise that resolves to a string indicating the server's response.
   */
  public async ping(): Promise<GenericResponse<string>> {
    return await this.pingClient();
  }

  // DEPRECATED APIS BELOW
  /**
   * Generates a unique database identifier (DBID) from the provided owner's identifier (e.g. wallet address, public key, etc.) and a database name.
   *
   * @param owner - The owner's identifier (e.g wallet address, public key, etc.). Ethereum addresses can be passed as a hex string (0x123...) or as bytes (Uint8Array). NEAR protocol public keys can be passed as the base58 encoded public key (with "ed25519:" prefix), a hex string, or bytes (Uint8Array).
   * @param name - The name of the database. This should be a unique name to identify the database.
   * @deprecated DBID's are no longer in use.  This method will be removed in the next major version.
   * @returns A string that represents the unique identifier for the database.
   */

  public getDBID(owner: string | Uint8Array, name: string): string {
    console.warn(
      'WARNING: `getDBID()` is deprecated and will be removed in the next major version. Please use `kwil.selectQuery(query, params?)` instead.'
    );
    return generateDBID(owner, name);
  }

  /**
   * Retrieves the schema of a database given its unique identifier (DBID).
   *
   * @param dbid - The unique identifier of the database. The DBID can be generated using the kwil.getDBID method.
   * @deprecated Use `kwil.selectQuery(query, params?)` instead. This method will be removed in the next major version.
   * @returns A promise that resolves to the schema of the database.
   */
  public async getSchema(dbid: string): Promise<GenericResponse<Database>> {
    console.warn(
      'WARNING: `getSchema()` is deprecated and will be removed in the next major version. Please use `kwil.selectQuery()` instead.'
    );
    throw new Error(
      'The `getSchema()` method is no longer supported. Please use `kwil.selectQuery(query, params?)` instead.'
    );
  }

  /**
   * Deploys a database to the Kwil network.
   *
   * @param deployBody - The body of the database to deploy. This should use the `DeployBody` interface.
   * @param kwilSigner - The signer for the database deployment.
   * @param synchronous - (optional) If true, the broadcast will wait for the transaction to be mined before returning. If false, the broadcast will return the transaction hash immediately, regardless of if the transaction is successful. Defaults to false.
   * @deprecated Use `kwil.execSql()` instead. This method will be removed in the next major version.
   * @returns A promise that resolves to the receipt of the transaction.
   */
  public async deploy(
    deployBody: DeployBody,
    kwilSigner: KwilSigner,
    synchronous?: boolean
  ): Promise<GenericResponse<TxReceipt>> {
    console.warn(
      'WARNING: `deploy()` is deprecated and will be removed in the next major version. Please use `kwil.execSql()` instead.'
    );
    throw new Error(
      'The `deploy()` method is no longer supported. Please use `kwil.execSql()` instead.'
    );
  }

  /**
   * Drops a database from the Kwil network.
   *
   * @param dropBody - The body of the database to drop. This should use the `DropBody` interface.
   * @param kwilSigner - The signer for the database drop.
   * @param synchronous - (optional) If true, the broadcast will wait for the transaction to be mined before returning. If false, the broadcast will return the transaction hash immediately, regardless of if the transaction is successful. Defaults to false.
   * @deprecated Use `kwil.execSql()` instead. This method will be removed in the next major version.
   * @returns A promise that resolves to the receipt of the transaction.
   */
  public async drop(
    dropBody: DropBody,
    kwilSigner: KwilSigner,
    synchronous?: boolean
  ): Promise<GenericResponse<TxReceipt>> {
    console.warn(
      'WARNING: `drop()` is deprecated and will be removed in the next major version. Please use `kwil.execSql()` instead.'
    );
    throw new Error(
      'The `drop()` method is no longer supported. Please use `kwil.execSql()` instead.'
    );
  }

  /**
   * Lists all databases owned by a particular owner.
   *
   * @param owner (optional) - Lists the databases on a network. Can pass and owner identifier to see all the databases deployed by a specific account, or leave empty to see al the databases deployed on the network. The owner's public key (Ethereum or NEAR Protocol). Ethereum keys can be passed as a hex string (0x123...) or as bytes (Uint8Array).
   * @deprecated Use `kwil.selectQuery(query, params?)` instead. This method will be removed in the next major version.
   * @returns A promise that resolves to a list of database names.
   */

  public async listDatabases(owner?: string | Uint8Array): Promise<GenericResponse<DatasetInfo[]>> {
    console.warn(
      'WARNING: `listDatabases()` is deprecated and will be removed in the next major version. Please use `kwil.selectQuery(query, params?)` instead.'
    );
    throw new Error(
      'The `listDatabases()` method is no longer supported. Please use `kwil.selectQuery(query, params?)` instead.'
    );
  }

  /**
   * Calls a Kwil node. This can be used to execute read-only ('view') actions on Kwil.
   *
   * @param {CallBody} callBody - The message to send. The message can be built using the buildMsg() method in the Action class.
   * @param {KwilSigner} kwilSigner (optional) - KwilSigner should be passed if the action requires authentication OR if the action uses a `@caller` contextual variable. If `@caller` is used and authentication is not required, the user will not be prompted to authenticate; however, the user's identifier will be passed as the sender.
   * @param {(...args: any) => void} cookieHandlerCallback (optional) - the callback to handle the cookie if in the NODE environment
   * @returns A promise that resolves to the receipt of the message.
   */
  protected async baseCall<T extends Object>(
    callBody: CallBody,
    kwilSigner?: KwilSigner,
    cookieHandlerCallback?: { setCookie: () => void; resetCookie: () => void }
  ): Promise<GenericResponse<MsgReceipt<T>>> {
    // Ensure auth mode is set
    await this.ensureAuthenticationMode();

    if (this.authMode === AuthenticationMode.OPEN) {
      // if nodeJS user passes a cookie, use it for the call
      if (cookieHandlerCallback) {
        cookieHandlerCallback.setCookie();
      }
      const message = await this.buildMessage(callBody, kwilSigner);
      const senderKey = message.sender ? sessionTokenKey(message.sender) : undefined;
      let tokenSent = senderKey ? this.sessionTokenFor(senderKey) : undefined;

      let response = await this.callWithFallback(message);

      // if nodeJS user passes a cookie, reset it after the call
      if (cookieHandlerCallback) {
        cookieHandlerCallback.resetCookie();
      }

      // Tokens are off for calls, so the gateway has not refused this signer's
      // held token: try it once before a sign-in replaces it.
      const held =
        senderKey && !this.sendSessionTokens ? this.sessionTokens.get(senderKey) : undefined;
      if (response.authCode === AuthErrorCodes.KGW_MODE && held) {
        this.sendSessionTokens = true;
        tokenSent = held;
        response = await this.callWithFallback(message);
      }

      if (response.authCode === AuthErrorCodes.KGW_MODE) {
        const current = senderKey ? this.sessionTokenFor(senderKey) : undefined;
        // the gateway refused the token: it expired, or the gateway restarted
        if (senderKey && tokenSent && current === tokenSent) {
          this.updateSessionToken(senderKey, undefined);
        }

        // if the user is not authenticated, prompt the user to authenticate
        if (this.autoAuthenticate) {
          if (!kwilSigner) {
            throw new Error('KGW authentication requires a KwilSigner');
          }

          // If a newer token arrived while this call was in flight, another call
          // has signed in already, so the retry uses that token.
          if (!current || current === tokenSent) {
            const res = await this.authenticateKGWOnce(kwilSigner);

            // if cookie was returned with res.data, we are in nodejs and need to set the cookie
            if (res.data && 'cookie' in res.data) {
              this.cookie = res.data.cookie;
            }
          }
          // the retry has the same fallback as the call
          return await this.callWithFallback(message);
        }
      }
      return response
    }
    if (this.authMode === AuthenticationMode.PRIVATE) {
      const authBody = await this.handleAuthenticatePrivate(callBody, kwilSigner);
      const message = await this.buildMessage(
        callBody,
        kwilSigner,
        authBody.challenge,
        authBody.signature
      );
      // a private node is not a gateway, so its calls carry no gateway token
      return await this.callClient(message, false);
    }

    throw new Error(
      'Unexpected authentication mode. If you hit this error, please report it to the Kwil team.'
    );
  }

  /**
   * Sends a call with its signer's token, if the client holds one and tokens are
   * on for calls. Only a call the browser stopped before any answer may be a
   * gateway that refuses the header; errors the gateway answered and timeouts
   * are thrown as they are, and the token is kept.
   */
  private async callWithFallback(message: Message): Promise<CallClientResponse<any>> {
    const senderKey = message.sender ? sessionTokenKey(message.sender) : undefined;
    const token = senderKey ? this.sessionTokenFor(senderKey) : undefined;
    try {
      return await this.callClient(message);
    } catch (error) {
      if (!token || !isNetworkError(error)) {
        throw error;
      }
      return await this.callPastRefusedToken(message, error);
    }
  }

  /**
   * A call that carried a token was stopped before any answer, as a refused CORS
   * preflight is when the gateway's list lacks Authorization. It is sent once
   * more with the token, in case the network blinked, and then without it. If the
   * call without the token gets an answer, even an error, the token is tried once
   * more, so a gateway that was down for a moment is not taken for one that
   * refuses the header. Only when that try is stopped too does the client stop
   * sending tokens with calls, and the caller gets the answer to the call without
   * the token. The client keeps the tokens: logout still sends them, a call the
   * gateway then refuses tries its signer's held token again, and a sign-in that
   * returns a token turns them back on. If the call without the token gets no
   * answer, the first error is thrown.
   */
  private async callPastRefusedToken(
    message: Message,
    firstError: unknown
  ): Promise<CallClientResponse<any>> {
    try {
      return await this.callClient(message);
    } catch (error) {
      if (!isNetworkError(error)) {
        throw error;
      }
    }

    let response: CallClientResponse<any> | undefined;
    let answeredError: unknown;
    try {
      response = await this.callClient(message, false);
    } catch (error) {
      if (isUnanswered(error)) {
        throw firstError;
      }
      answeredError = error;
    }

    try {
      return await this.callClient(message);
    } catch (error) {
      if (!isNetworkError(error)) {
        throw error;
      }
    }
    this.sendSessionTokens = false;
    if (response === undefined) {
      throw answeredError;
    }
    return response;
  }

  /**
   * Signs in to the gateway. Calls that need a sign-in at the same time share
   * one, so the wallet is asked to sign once rather than once per call.
   */
  private authenticateKGWOnce(signer: KwilSigner): Promise<GenericResponse<AuthSuccess<T>>> {
    const key = sessionTokenKey(signer.identifier);
    const pending = this.pendingKGWAuth.get(key);
    if (pending) {
      return pending;
    }

    const promise = this.auth.authenticateKGW(signer).finally(() => {
      if (this.pendingKGWAuth.get(key) === promise) {
        this.pendingKGWAuth.delete(key);
      }
    });
    this.pendingKGWAuth.set(key, promise);
    return promise;
  }

  /**
   * Returns the gateway session token the client holds for a signer, if any. A
   * gateway that can carry the session in a header returns one at sign-in; the
   * client then sends it with that signer's calls as "Authorization: Bearer
   * <token>". To keep it across page loads, save it from onSessionToken and pass
   * it back in `sessionTokens`, or with setSessionToken.
   *
   * @param {HexString | Uint8Array} identifier - The signer's identifier, such as a wallet address.
   * @returns The session token, or undefined.
   */
  public getSessionToken(identifier: HexString | Uint8Array): string | undefined {
    return this.sessionTokens.get(sessionTokenKey(identifier));
  }

  /**
   * Sets or clears a signer's gateway session token, for example one saved on an
   * earlier page load. onSessionToken is not called for a change made here.
   *
   * @param {HexString | Uint8Array} identifier - The signer's identifier, such as a wallet address.
   * @param {string | undefined} token - The session token, or undefined to clear it.
   */
  public setSessionToken(identifier: HexString | Uint8Array, token: string | undefined): void {
    const key = sessionTokenKey(identifier);
    if (token) {
      this.sessionTokens.set(key, token);
    } else {
      this.sessionTokens.delete(key);
    }
  }

  /**
   * Check if authMode is already set, if not call healthModeCheckClient()
   * healthModeCheckClient => RPC call to retrieve health of blockchain and kwild mode (PRIVATE or OPEN (PUBLIC))
   *
   */
  private async ensureAuthenticationMode(): Promise<void> {
    if (!this.authMode) {
      const health = await this.healthModeCheckClient();
      this.authMode = health.data?.mode;
    }
  }

  /**
   * Builds a message with a chainId, namespace, name, and description of the action.
   * NOT INCLUDED => challenge, sender, signature
   *
   * @param callBody - The message to send. The message can be built using the buildMsg() method in the Action class.
   * @param kwilSigner (optional) - KwilSigner should be passed if the action requires authentication OR if the action uses a `@caller` contextual variable. If `@caller` is used and authentication is not required, the user will not be prompted to authenticate; however, the user's identifier will be passed as the sender.
   * @param challenge (optional) - To ensure a challenge is passed into the message before the signer in PRIVATE mode
   * @param signature (optional) - To ensure a signature is passed into the message before the signer in PRIVATE mode
   * @returns A message object that can be sent to the Kwil network.
   * @throws — Will throw an error if the action is being built or if there's an issue with the schema or account retrieval.
   * @throws — Will throw an error if the action is not a view action.
   */
  private async buildMessage(
    callBody: CallBody,
    kwilSigner?: KwilSigner,
    challenge?: string,
    signature?: Base64String
  ): Promise<Message> {
    if (!callBody.name) {
      throw new Error('name is required in actionBody');
    }

    const namespace = resolveNamespace(callBody);

    // ActionInput[] is deprecated. So we are converting any ActionInput[] to an Entries[]
    let inputs: NamedParams[] | PositionalParams[] = [];
    if (callBody.inputs && transformActionInput.isActionInputArray(callBody.inputs)) {
      // For a call only one entry is allowed, so we only need to convert the first ActionInput
      inputs = [transformActionInput.toSingleEntry(callBody.inputs)];
    } else if (callBody.inputs && isNamedParam(callBody.inputs)) {
      inputs = [callBody.inputs];
    } else {
      inputs = callBody.inputs ? [callBody.inputs] : [];
    }
    
    // pre Challenge message
    let msg = Action.createTx<EnvironmentType.BROWSER>(this, {
      chainId: this.chainId,
      namespace,
      actionName: callBody.name,
      description: '',
      actionInputs: inputs,
      types: callBody.types,
    });

    /**
     * PUBLIC MODE
     * include the sender when the user passes a KwilSigner to kwil.call().
     * This is because the sender is required for queries that use @caller
     *
     */
    if (kwilSigner && this.authMode === AuthenticationMode.OPEN) {
      this.addSignerToMessage(msg, kwilSigner);
    }

    /**
     * PRIVATE MODE
     * include the sender when the user passes a KwilSigner to kwil.call().
     * only AFTER a challenge and signature is attached to the message
     *
     */
    if (kwilSigner && this.authMode === AuthenticationMode.PRIVATE) {
      if (challenge && signature) {
        // add challenge and signature to the message
        msg.challenge = challenge;
        msg.signature = signature;
        this.addSignerToMessage(msg, kwilSigner);
      }
    }

    return await msg.buildMsg(this.authMode === AuthenticationMode.PRIVATE);
  }

  /**
   * Adds a signer to the message
   *
   * @param msgBuilder - The Action class that handles the building of the message
   * @param kwilSigner - KwilSigner should be passed if the action requires authentication OR if the action uses a `@caller` contextual variable. If `@caller` is used and authentication is not required, the user will not be prompted to authenticate; however, the user's identifier will be passed as the sender.
   * @returns the Action class responsible for building the view action message with the sender attached
   *
   */
  private addSignerToMessage(
    msg: Action<EnvironmentType.BROWSER>,
    kwilSigner: KwilSigner
  ): Action<EnvironmentType.BROWSER> {
    msg.signer = kwilSigner.signer;
    msg.signatureType = kwilSigner.signatureType;
    msg.identifier = kwilSigner.identifier;

    return msg;
  }

  /**
   * Checks authentication errors for PRIVATE mode
   * Signs message and then retries request for successful response
   *
   * @param {CallBodyNode} actionBody - The message to send. The message can be built using the buildMsg() method in the Action class.
   * @param {KwilSigner} kwilSigner (optional) - KwilSigner should be passed if the action requires authentication OR if the action uses a `@caller` contextual variable. If `@caller` is used and authentication is not required, the user will not be prompted to authenticate; however, the user's identifier will be passed as the sender.
   * @returns the authentication body that consists of the challenge and signature required for PRIVATE mode
   */

  private async handleAuthenticatePrivate(
    actionBody: CallBody,
    kwilSigner?: KwilSigner
  ): Promise<AuthBody> {
    if (this.autoAuthenticate) {
      try {
        // PRIVATE MODE AUTHENTICATION
        if (this.authMode === AuthenticationMode.PRIVATE) {
          if (!kwilSigner) {
            throw new Error('Private mode authentication requires a KwilSigner.');
          }

          return await this.auth.authenticatePrivateMode(actionBody, kwilSigner);
        }
      } catch (error) {
        throw new Error(`Authentication failed: ${error}`);
      }
    }

    throw new Error('Authentication process did not complete successfully');
  }
}
