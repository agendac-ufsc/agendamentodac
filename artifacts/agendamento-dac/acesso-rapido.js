// Acesso rápido (Muse): leitura das inscrições e do arquivo pela API.
//
// O assistente não consegue alcançar o Redis direto (a rede do ambiente
// bloqueia a saída para o Upstash) e a sessão do admin não se mantém entre
// uma chamada e outra. Por isso o painel do admin gera um token de leitura
// (só leitura das duas listas abaixo) e o Muse o usa como Bearer:
//
//   GET /api/admin/dados-unificados?incluirArquivadas=true
//   GET /api/admin/arquivadas
//
// O token é guardado no Redis só como hash SHA-256 e nunca volta a ser
// exibido depois de gerado. Gerar um novo invalida o anterior; revogar
// apaga o hash. O token NÃO autoriza nenhuma outra rota do admin
// (excluir, arquivar, mudar regras ou configurações continuam exigindo
// a sessão do admin no navegador).
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');

const ACESSO_RAPIDO_TOKEN_KEY = 'muse_acesso_rapido_token_hash';
const TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/;
const HASH_HEX_PATTERN = /^[0-9a-f]{64}$/;

function gerarTokenAcessoRapido() {
    return randomBytes(32).toString('hex');
}

function hashTokenAcessoRapido(token) {
    return createHash('sha256').update(String(token || '')).digest('hex');
}

function verificarTokenAcessoRapido(token, hashArmazenado) {
    const esperado = String(hashArmazenado || '');
    if (!HASH_HEX_PATTERN.test(esperado)) return false;
    const fornecido = hashTokenAcessoRapido(token);
    const a = Buffer.from(esperado, 'utf8');
    const b = Buffer.from(fornecido, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

function extrairTokenBearer(req) {
    const auth = String(req?.headers?.authorization || '');
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    return match ? match[1] : '';
}

async function verificarBearerAcessoRapido(redisClient, token) {
    if (!redisClient || !TOKEN_HEX_PATTERN.test(String(token || ''))) return false;
    try {
        const hashArmazenado = await redisClient.get(ACESSO_RAPIDO_TOKEN_KEY);
        return verificarTokenAcessoRapido(token, typeof hashArmazenado === 'string' ? hashArmazenado : '');
    } catch {
        return false;
    }
}

module.exports = {
    ACESSO_RAPIDO_TOKEN_KEY,
    gerarTokenAcessoRapido,
    hashTokenAcessoRapido,
    verificarTokenAcessoRapido,
    extrairTokenBearer,
    verificarBearerAcessoRapido
};
