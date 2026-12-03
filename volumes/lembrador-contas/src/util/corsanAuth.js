import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import logger from './logger.js';

export const CORSAN_B2C_AUTHORITY = 'https://aeclientes.b2clogin.com/aeclientes.onmicrosoft.com/B2C_1A_SIGNUP_SIGNIN';
export const CORSAN_B2C_AUTHORIZE_URL = `${CORSAN_B2C_AUTHORITY}/oauth2/v2.0/authorize`;
export const CORSAN_B2C_TOKEN_URL = `${CORSAN_B2C_AUTHORITY}/oauth2/v2.0/token`;
export const CORSAN_REDIRECT_URI = 'https://cliente.corsan.com.br/validar-matricula';
export const CORSAN_PORTAL_ORIGIN = 'https://cliente.corsan.com.br';

export function getCorsanConfig() {
    const saved = _memoryToken?.config || {};
    return {
        clientId: String(saved.clientId || process.env.CORSAN_CLIENT_ID || '').trim(),
        apiScope: String(saved.apiScope || process.env.CORSAN_API_SCOPE || '').trim(),
        apimSubscriptionKey: String(saved.apimSubscriptionKey || process.env.CORSAN_APIM_SUBSCRIPTION_KEY || '').trim(),
        tenantId: String(saved.tenantId || process.env.CORSAN_TENANT_ID || '').trim(),
    };
}

export function getCorsanClientId() {
    const { clientId } = getCorsanConfig();
    if (!clientId) {
        throw new Error('Corsan Client ID não configurado (defina na UI do conector ou em CORSAN_CLIENT_ID).');
    }
    return clientId;
}

export function getCorsanScopes() {
    const { apiScope } = getCorsanConfig();
    if (!apiScope) {
        throw new Error('Corsan API Scope não configurado (defina na UI do conector ou em CORSAN_API_SCOPE).');
    }
    return `openid profile offline_access ${apiScope}`;
}

export function getApimSubscriptionKey() {
    const { apimSubscriptionKey } = getCorsanConfig();
    if (!apimSubscriptionKey) {
        throw new Error('Corsan APIM Subscription Key não configurada (defina na UI do conector ou em CORSAN_APIM_SUBSCRIPTION_KEY).');
    }
    return apimSubscriptionKey;
}

export function getInitialTenantId() {
    return getCorsanConfig().tenantId;
}

export const CONSOLE_EXTRACT_SNIPPET =
    "(()=>{const a=[...Object.values(localStorage),...Object.values(sessionStorage)];const t=a.map(v=>{try{return JSON.parse(v)}catch{return null}}).find(x=>x?.credentialType==='RefreshToken')?.secret;if(t){copy(t);return `Copiado! (${t.length} chars)`}return 'RefreshToken não encontrado — verifique se está logado em cliente.corsan.com.br'})()";

const CREDENTIALS_DIR = path.join(process.cwd(), '.credentials');
const DEFAULT_TOKEN_PATH = path.join(CREDENTIALS_DIR, 'corsan-oauth.json');
const PKCE_SESSION_TTL_MS = 15 * 60 * 1000;

let _tokenFilePath = DEFAULT_TOKEN_PATH;
let _memoryToken = null;
let _diskLoaded = false;
let _refreshPromise = null;
const _pendingPkceByState = new Map();
let _latestPkceVerifier = null;

export function setTokenFilePath(customPath) {
    _tokenFilePath = customPath || DEFAULT_TOKEN_PATH;
    _memoryToken = null;
    _diskLoaded = false;
}

export function clearAuthStateForTests() {
    _memoryToken = null;
    _diskLoaded = true;
    _refreshPromise = null;
    _pendingPkceByState.clear();
    _latestPkceVerifier = null;
}

async function loadTokenFromDisk() {
    if (_diskLoaded) return _memoryToken;
    _diskLoaded = true;
    try {
        const raw = await fs.promises.readFile(_tokenFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && (parsed.refresh_token || parsed.config)) {
            _memoryToken = parsed;
            return _memoryToken;
        }
    } catch {
        // File does not exist yet
    }

    const envRefresh = String(process.env.CORSAN_REFRESH_TOKEN || '').trim();
    if (envRefresh) {
        _memoryToken = {
            refresh_token: envRefresh,
            access_token: '',
            expires_at: 0,
            updated_at: new Date().toISOString(),
        };
    }
    return _memoryToken;
}

async function saveTokenToDisk(tokenRecord) {
    const existingConfig = _memoryToken?.config;
    const merged = existingConfig && !tokenRecord.config
        ? { ...tokenRecord, config: existingConfig }
        : tokenRecord;
    _memoryToken = merged;
    _diskLoaded = true;
    try {
        const dir = path.dirname(_tokenFilePath);
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(_tokenFilePath, JSON.stringify(merged, null, 2), { mode: 0o600 });
    } catch (err) {
        logger.warn({ err }, 'Failed to persist Corsan OAuth token to .credentials');
    }
}

export async function saveOAuthConfig(partialConfig = {}) {
    const current = (await loadTokenFromDisk()) || {};
    const prevCfg = current.config || {};
    const nextCfg = { ...prevCfg };

    for (const key of ['clientId', 'apiScope', 'apimSubscriptionKey', 'tenantId']) {
        if (typeof partialConfig[key] === 'string') {
            const val = partialConfig[key].trim();
            if (val) nextCfg[key] = val;
        }
    }

    const updated = {
        ...current,
        config: nextCfg,
        updated_at: new Date().toISOString(),
    };
    await saveTokenToDisk(updated);
    return getOAuthStatus();
}

export async function disconnectOAuth() {
    const current = await loadTokenFromDisk();
    const preservedConfig = current?.config;
    if (preservedConfig && Object.keys(preservedConfig).length > 0) {
        await saveTokenToDisk({
            config: preservedConfig,
            updated_at: new Date().toISOString(),
        });
        return;
    }
    _memoryToken = null;
    _diskLoaded = true;
    try {
        await fs.promises.unlink(_tokenFilePath);
    } catch (err) {
        if (err?.code !== 'ENOENT') {
            logger.warn({ err }, 'Failed to delete Corsan OAuth token file');
        }
    }
}

export async function getOAuthStatus() {
    const token = await loadTokenFromDisk();
    const cfg = getCorsanConfig();
    return {
        connected: Boolean(token?.refresh_token),
        expiresAt: token?.expires_at || null,
        updatedAt: token?.updated_at || null,
        configReady: Boolean(cfg.clientId && cfg.apiScope && cfg.apimSubscriptionKey),
        configured: {
            clientId: Boolean(cfg.clientId),
            apiScope: Boolean(cfg.apiScope),
            apimSubscriptionKey: Boolean(cfg.apimSubscriptionKey),
            tenantId: Boolean(cfg.tenantId),
        },
    };
}

function pruneExpiredPkceSessions() {
    const now = Date.now();
    for (const [state, entry] of _pendingPkceByState.entries()) {
        if (now - entry.createdAt > PKCE_SESSION_TTL_MS) {
            _pendingPkceByState.delete(state);
        }
    }
}

export function createPkceAuthSession() {
    pruneExpiredPkceSessions();
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = `lc_${crypto.randomBytes(12).toString('base64url')}`;

    const entry = { codeVerifier, createdAt: Date.now() };
    _pendingPkceByState.set(state, entry);
    _latestPkceVerifier = entry;

    const params = new URLSearchParams({
        client_id: getCorsanClientId(),
        response_type: 'code',
        redirect_uri: CORSAN_REDIRECT_URI,
        response_mode: 'fragment',
        scope: getCorsanScopes(),
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
    });

    return {
        authUrl: `${CORSAN_B2C_AUTHORIZE_URL}?${params.toString()}`,
        state,
        consoleSnippet: CONSOLE_EXTRACT_SNIPPET,
    };
}

function parsePastedAuthInput(rawInput) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
        throw new Error('Informe o refresh_token copiado do console ou a URL de redirecionamento contendo code=.');
    }

    // 1. Full redirect URL or query/fragment string with code=
    if (trimmed.includes('code=') && (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('#') || trimmed.startsWith('?'))) {
        let searchPart;
        let hashPart = '';
        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
            const parsed = new URL(trimmed);
            searchPart = parsed.search.replace(/^\?/, '');
            hashPart = parsed.hash.replace(/^#/, '');
        } else {
            searchPart = trimmed.replace(/^[?#]/, '');
        }
        const params = new URLSearchParams(hashPart || searchPart);
        const errorDesc = params.get('error_description') || params.get('error');
        if (errorDesc) {
            throw new Error(`Erro retornado pelo login da Corsan: ${errorDesc}`);
        }
        const code = params.get('code');
        const state = params.get('state') || '';
        if (code) {
            return { kind: 'auth_code', code, state };
        }
    }

    // 2. JSON object from MSAL localStorage entry (e.g. {"credentialType":"RefreshToken","secret":"..."})
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            const obj = JSON.parse(trimmed);
            if (typeof obj.refresh_token === 'string' && obj.refresh_token.trim()) {
                return { kind: 'refresh_token', refreshToken: obj.refresh_token.trim() };
            }
            if (typeof obj.secret === 'string' && obj.secret.trim()) {
                return { kind: 'refresh_token', refreshToken: obj.secret.trim() };
            }
        } catch {
            // fall through
        }
    }

    // 3. Raw refresh_token string (strip surrounding quotes if copied from DevTools)
    const unquoted = trimmed.replace(/^["']+|["']+$/g, '').trim();
    if (unquoted.length < 20 || /\s/.test(unquoted)) {
        throw new Error('Formato de token inválido. Cole o refresh_token extraído do navegador ou a URL completa com #code=.');
    }
    return { kind: 'refresh_token', refreshToken: unquoted };
}

async function postTokenRequest(formParams, includeSpaOrigin = true) {
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
    };
    if (includeSpaOrigin) {
        headers['Origin'] = CORSAN_PORTAL_ORIGIN;
        headers['Referer'] = `${CORSAN_PORTAL_ORIGIN}/`;
    }

    const response = await globalThis.fetch(CORSAN_B2C_TOKEN_URL, {
        method: 'POST',
        headers,
        body: new URLSearchParams(formParams).toString(),
        signal: AbortSignal.timeout(15000),
    });

    const text = await response.text();
    let json;
    try {
        json = JSON.parse(text);
    } catch {
        json = null;
    }

    if (!response.ok) {
        const errMsg = json?.error_description || json?.error || `HTTP ${response.status} ao obter token OAuth da Corsan`;
        const err = new Error(errMsg);
        err.status = response.status;
        err.oauthError = json?.error || '';
        throw err;
    }

    if (!json?.access_token) {
        throw new Error('Resposta OAuth da Corsan não retornou access_token.');
    }

    return json;
}

async function redeemTokenWithOriginFallback(formParams) {
    try {
        return await postTokenRequest(formParams, true);
    } catch (err) {
        const msg = String(err?.message || '');
        if (msg.includes('cross-origin') || msg.includes('Origin') || msg.includes('AADSTS90023')) {
            return await postTokenRequest(formParams, false);
        }
        throw err;
    }
}

function buildTokenRecord(tokenJson, fallbackRefreshToken = '') {
    const expiresInSec = Number(tokenJson.expires_in || tokenJson.ext_expires_in || 3600);
    const refreshToken = tokenJson.refresh_token || fallbackRefreshToken;
    if (!refreshToken) {
        throw new Error('A resposta OAuth da Corsan não incluiu um refresh_token (verifique o escopo offline_access).');
    }
    return {
        access_token: tokenJson.access_token,
        refresh_token: refreshToken,
        expires_at: Date.now() + expiresInSec * 1000,
        updated_at: new Date().toISOString(),
    };
}

export async function exchangeAuthorizationInput(rawInput) {
    await loadTokenFromDisk();
    const parsed = parsePastedAuthInput(rawInput);

    if (parsed.kind === 'auth_code') {
        pruneExpiredPkceSessions();
        const session = (parsed.state && _pendingPkceByState.get(parsed.state)) || _latestPkceVerifier;
        if (!session?.codeVerifier) {
            throw new Error('Sessão PKCE expirada ou não iniciada. Clique em "Gerar Link de Login" novamente.');
        }
        const tokenJson = await redeemTokenWithOriginFallback({
            client_id: getCorsanClientId(),
            grant_type: 'authorization_code',
            code: parsed.code,
            redirect_uri: CORSAN_REDIRECT_URI,
            code_verifier: session.codeVerifier,
            scope: getCorsanScopes(),
        });
        if (parsed.state) _pendingPkceByState.delete(parsed.state);
        const record = buildTokenRecord(tokenJson);
        await saveTokenToDisk(record);
        logger.info('Corsan OAuth tokens saved via authorization_code');
        return record;
    }

    // Validate refresh_token immediately by exchanging for a fresh access_token
    const tokenJson = await redeemTokenWithOriginFallback({
        client_id: getCorsanClientId(),
        grant_type: 'refresh_token',
        refresh_token: parsed.refreshToken,
        scope: getCorsanScopes(),
    });
    const record = buildTokenRecord(tokenJson, parsed.refreshToken);
    await saveTokenToDisk(record);
    logger.info('Corsan OAuth tokens validated and saved via refresh_token');
    return record;
}

export async function getValidAccessToken() {
    const current = await loadTokenFromDisk();
    if (!current?.refresh_token) {
        throw new Error(
            'Conta OAuth da Corsan não conectada. Abra Catálogo & Fontes → conector Corsan e conecte sua conta da Agência Virtual.'
        );
    }

    if (current.access_token && current.expires_at && Date.now() + 60_000 < current.expires_at) {
        return current.access_token;
    }

    if (_refreshPromise) {
        return _refreshPromise;
    }

    _refreshPromise = (async () => {
        const latest = await loadTokenFromDisk();
        const tokenJson = await redeemTokenWithOriginFallback({
            client_id: getCorsanClientId(),
            grant_type: 'refresh_token',
            refresh_token: latest.refresh_token,
            scope: getCorsanScopes(),
        });
        const updated = buildTokenRecord(tokenJson, latest.refresh_token);
        await saveTokenToDisk(updated);
        logger.info('Corsan OAuth access_token refreshed');
        return updated.access_token;
    })().finally(() => {
        _refreshPromise = null;
    });

    return _refreshPromise;
}

export default {
    getOAuthStatus,
    getCorsanConfig,
    getCorsanClientId,
    getCorsanScopes,
    getApimSubscriptionKey,
    getInitialTenantId,
    saveOAuthConfig,
    createPkceAuthSession,
    exchangeAuthorizationInput,
    getValidAccessToken,
    disconnectOAuth,
    setTokenFilePath,
    clearAuthStateForTests,
    CONSOLE_EXTRACT_SNIPPET,
};
