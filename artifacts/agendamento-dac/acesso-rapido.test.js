const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    ACESSO_RAPIDO_TOKEN_KEY,
    gerarTokenAcessoRapido,
    hashTokenAcessoRapido,
    verificarTokenAcessoRapido,
    extrairTokenBearer,
    verificarBearerAcessoRapido
} = require('./acesso-rapido');

test('token de acesso rápido é único, hexadecimal e tem o hash esperado', () => {
    const token = gerarTokenAcessoRapido();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.notEqual(token, gerarTokenAcessoRapido());
    assert.equal(hashTokenAcessoRapido(token), require('node:crypto').createHash('sha256').update(token).digest('hex'));
});

test('verificação do token só aceita o token certo com o hash certo', () => {
    const token = gerarTokenAcessoRapido();
    const hash = hashTokenAcessoRapido(token);
    assert.equal(verificarTokenAcessoRapido(token, hash), true);
    assert.equal(verificarTokenAcessoRapido(gerarTokenAcessoRapido(), hash), false);
    assert.equal(verificarTokenAcessoRapido(token, hashTokenAcessoRapido(gerarTokenAcessoRapido())), false);
    assert.equal(verificarTokenAcessoRapido('', hash), false);
    assert.equal(verificarTokenAcessoRapido(token, ''), false);
    assert.equal(verificarTokenAcessoRapido(token, null), false);
    assert.equal(verificarTokenAcessoRapido(token, 'nao-e-um-hash'), false);
});

test('extração do Bearer só aceita o esquema Bearer', () => {
    assert.equal(extrairTokenBearer({ headers: { authorization: 'Bearer abc123' } }), 'abc123');
    assert.equal(extrairTokenBearer({ headers: { authorization: 'bearer ABCDEF' } }), 'ABCDEF');
    assert.equal(extrairTokenBearer({ headers: { authorization: 'Basic abc123' } }), '');
    assert.equal(extrairTokenBearer({ headers: {} }), '');
    assert.equal(extrairTokenBearer({}), '');
    assert.equal(extrairTokenBearer(null), '');
});

test('verificação contra o Redis aceita o token guardado e recusa os demais', async () => {
    const token = gerarTokenAcessoRapido();
    const redisFalso = { get: async key => {
        assert.equal(key, ACESSO_RAPIDO_TOKEN_KEY);
        return hashTokenAcessoRapido(token);
    } };
    assert.equal(await verificarBearerAcessoRapido(redisFalso, token), true);
    assert.equal(await verificarBearerAcessoRapido(redisFalso, gerarTokenAcessoRapido()), false);
    assert.equal(await verificarBearerAcessoRapido(redisFalso, 'curto'), false);
    assert.equal(await verificarBearerAcessoRapido(null, token), false);
    assert.equal(await verificarBearerAcessoRapido({ get: async () => { throw new Error('redis fora'); } }, token), false);
    assert.equal(await verificarBearerAcessoRapido({ get: async () => null }, token), false);
});

test('rota do token de acesso rápido vai para o servidor do projeto', () => {
    const configPath = path.join(__dirname, '..', '..', 'vercel.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(config.routes.some(route => route.src === '^/api/admin/acesso-rapido/token$' && route.dest === '/api/[...path].js'));
});
