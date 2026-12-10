const test = require('node:test');
const assert = require('node:assert/strict');
const { createAssessmentStore } = require('./assessment-store');
const {
    encontrarCriterioEliminatorioReprovado,
    encontrarDesclassificacaoProposta,
    podeCorrigirDesclassificacao
} = require('./evaluation-disqualification');

class MemoryRedis {
    constructor() {
        this.values = new Map();
        this.sets = new Map();
    }

    async get(key) {
        const value = this.values.get(key);
        return value === undefined ? null : structuredClone(value);
    }

    async set(key, value, options = {}) {
        if (options.nx && this.values.has(key)) return null;
        this.values.set(key, structuredClone(value));
        return 'OK';
    }

    async mget(...keys) {
        return Promise.all(keys.map(key => this.get(key)));
    }

    async scan(cursor, options = {}) {
        const prefix = String(options.match || '').replace(/\*$/, '');
        return ['0', [...this.values.keys()].filter(key => key.startsWith(prefix))];
    }

    async smembers(key) {
        return [...(this.sets.get(key) || [])];
    }

    async del(key) {
        const existed = this.values.delete(key) || this.sets.delete(key);
        return existed ? 1 : 0;
    }

    multi() {
        const operations = [];
        const transaction = {
            set: (key, value, options = {}) => {
                operations.push(() => this.set(key, value, options));
                return transaction;
            },
            sadd: (key, ...members) => {
                operations.push(async () => {
                    const set = this.sets.get(key) || new Set();
                    const before = set.size;
                    members.forEach(member => set.add(String(member)));
                    this.sets.set(key, set);
                    return set.size - before;
                });
                return transaction;
            },
            srem: (key, ...members) => {
                operations.push(async () => {
                    const set = this.sets.get(key) || new Set();
                    const before = set.size;
                    members.forEach(member => set.delete(String(member)));
                    this.sets.set(key, set);
                    return before - set.size;
                });
                return transaction;
            },
            del: (...keys) => {
                operations.push(async () => {
                    let deleted = 0;
                    keys.forEach(key => {
                        if (this.values.delete(key) || this.sets.delete(key)) deleted += 1;
                    });
                    return deleted;
                });
                return transaction;
            },
            exec: async () => Promise.all(operations.map(operation => operation()))
        };
        return transaction;
    }
}

test('avaliações de avaliadores diferentes persistem sem sobrescrever umas às outras', async () => {
    const redis = new MemoryRedis();
    const firstSession = createAssessmentStore(redis);

    await firstSession.save({
        inscriptionId: 'inscricao-42',
        evaluatorEmail: 'Avaliadora@exemplo.org',
        scoresJson: { A: 2 },
        finalized: true
    });
    await firstSession.save({
        inscriptionId: 'inscricao-42',
        evaluatorEmail: 'outro@exemplo.org',
        scoresJson: { A: 1 },
        finalized: true
    });

    const afterRestart = createAssessmentStore(redis);
    const all = await afterRestart.getByInscription('inscricao-42');
    const firstEvaluator = await afterRestart.getByEvaluator('AVALIADORA@EXEMPLO.ORG');

    assert.equal(all.length, 2);
    assert.equal(firstEvaluator.length, 1);
    assert.equal(firstEvaluator[0].scoresJson.A, 2);
    assert.equal(firstEvaluator[0].finalized, true);
});

test('migra avaliações antigas do array por inscrição para o índice persistente do avaliador', async () => {
    const redis = new MemoryRedis();
    await redis.set('avaliacoes_legacy-7', [{
        inscriptionId: 'legacy-7',
        evaluatorEmail: 'Legado@exemplo.org',
        scoresJson: { A: 2, B: 1 },
        finalized: true,
        updatedAt: '2026-09-30T12:00:00.000Z'
    }]);

    const firstSession = createAssessmentStore(redis);
    const migrated = await firstSession.getByEvaluator('legado@exemplo.org');
    assert.equal(migrated.length, 1);
    assert.deepEqual(migrated[0].scoresJson, { A: 2, B: 1 });

    // The new record remains available even if the old aggregate is later absent.
    await redis.set('avaliacoes_legacy-7', []);
    const afterRestart = createAssessmentStore(redis);
    const persisted = await afterRestart.getByEvaluator('LEGADO@EXEMPLO.ORG');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].finalized, true);
});

test('exclui todas as avaliações de uma inscrição sem afetar as demais do avaliador', async () => {
    const redis = new MemoryRedis();
    const store = createAssessmentStore(redis);

    await store.save({
        inscriptionId: 'remover-42',
        evaluatorEmail: 'primeiro@exemplo.org',
        scoresJson: { A: 2 },
        finalized: true
    });
    await store.save({
        inscriptionId: 'remover-42',
        evaluatorEmail: 'segundo@exemplo.org',
        scoresJson: { A: 1 },
        finalized: true
    });
    await store.save({
        inscriptionId: 'manter-99',
        evaluatorEmail: 'primeiro@exemplo.org',
        scoresJson: { A: 0 },
        finalized: true
    });

    assert.equal(await store.deleteByInscription('remover-42'), 2);
    assert.deepEqual(await store.getByInscription('remover-42'), []);
    assert.deepEqual(
        (await store.getByEvaluator('primeiro@exemplo.org')).map(record => record.inscriptionId),
        ['manter-99']
    );
    assert.deepEqual(await store.getByEvaluator('segundo@exemplo.org'), []);
});

test('identifica reprovação automática somente nos itens 8.1.1 e 8.1.2 com nota zero', () => {
    assert.equal(encontrarCriterioEliminatorioReprovado({ __nivel_avaliacao: 0 })?.item, '8.1.1');
    assert.equal(encontrarCriterioEliminatorioReprovado({ __nivel_avaliacao_812: '0' })?.item, '8.1.2');
    assert.equal(encontrarCriterioEliminatorioReprovado({ __nivel_avaliacao: 1 }), null);
    assert.equal(encontrarCriterioEliminatorioReprovado({ __nivel_avaliacao: '' }), null);
    assert.equal(encontrarCriterioEliminatorioReprovado({ __nivel_avaliacao_813: 0 }), null);
});

test('reprovação registrada por qualquer avaliador encerra a proposta', () => {
    const desclassificacao = encontrarDesclassificacaoProposta([
        { evaluatorEmail: 'primeiro@exemplo.invalid', scoresJson: { __nivel_avaliacao: 2 } },
        { evaluatorEmail: 'segundo@exemplo.invalid', scoresJson: { __nivel_avaliacao_812: 0 } }
    ]);

    assert.equal(desclassificacao?.item, '8.1.2');
    assert.equal(encontrarDesclassificacaoProposta(null), null);
});

test('permite ao avaliador corrigir somente o item eliminatório que ele próprio reprovou', () => {
    const avaliacoes = [
        {
            evaluatorEmail: 'primeiro@exemplo.invalid',
            scoresJson: { __nivel_avaliacao: 0, __nivel_avaliacao_812: 1 }
        },
        {
            evaluatorEmail: 'segundo@exemplo.invalid',
            scoresJson: { __nivel_avaliacao: 2 }
        }
    ];

    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        ' PRIMEIRO@EXEMPLO.INVALID ',
        { __nivel_avaliacao: 1, __nivel_avaliacao_label: 'Atende parcialmente' },
        false
    ), true);
    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'primeiro@exemplo.invalid',
        { __nivel_avaliacao_812: 2 },
        false
    ), false);
    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'segundo@exemplo.invalid',
        { __nivel_avaliacao: 1 },
        false
    ), false);
    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'primeiro@exemplo.invalid',
        { __nivel_avaliacao_812: 1 },
        false
    ), false);
    assert.equal(podeCorrigirDesclassificacao(
        [{
            evaluatorEmail: 'primeiro@exemplo.invalid',
            scoresJson: { __nivel_avaliacao: 0, __nivel_avaliacao_812: 0 }
        }],
        'primeiro@exemplo.invalid',
        { __nivel_avaliacao_812: 2 },
        false
    ), true);
});

test('não permite finalizar nem alterar vários critérios durante correção da reprovação', () => {
    const avaliacoes = [{
        evaluatorEmail: 'avaliadora@exemplo.invalid',
        scoresJson: { __nivel_avaliacao_812: 0 }
    }];

    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'avaliadora@exemplo.invalid',
        { __nivel_avaliacao_812: 1 },
        true
    ), false);
    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'avaliadora@exemplo.invalid',
        { __nivel_avaliacao_812: 1, __nivel_avaliacao: 2 },
        false
    ), false);
    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'avaliadora@exemplo.invalid',
        { __nivel_avaliacao_812: 9 },
        false
    ), false);
    assert.equal(podeCorrigirDesclassificacao(
        avaliacoes,
        'avaliadora@exemplo.invalid',
        { __nivel_avaliacao_812: '' },
        false
    ), false);
});

test('recalcula a reprovação após uma correção e mantém outras reprovações ativas', () => {
    const corrigida = [
        { evaluatorEmail: 'primeiro@exemplo.invalid', scoresJson: { __nivel_avaliacao: 1 } },
        { evaluatorEmail: 'segundo@exemplo.invalid', scoresJson: { __nivel_avaliacao_812: 2 } }
    ];
    const aindaReprovada = [
        ...corrigida,
        { evaluatorEmail: 'terceiro@exemplo.invalid', scoresJson: { __nivel_avaliacao_812: 0 } }
    ];

    assert.equal(encontrarDesclassificacaoProposta(corrigida), null);
    assert.equal(encontrarDesclassificacaoProposta(aindaReprovada)?.item, '8.1.2');
});

test('lista global inclui finalizadas de todos os avaliadores e de registros legados, sem duplicar as já migradas', async () => {
    const redis = new MemoryRedis();
    const store = createAssessmentStore(redis);

    await store.save({
        inscriptionId: 'ativa-1',
        evaluatorEmail: 'primeiro@exemplo.org',
        scoresJson: { A: 2 },
        finalized: true
    });
    await store.save({
        inscriptionId: 'ativa-1',
        evaluatorEmail: 'segundo@exemplo.org',
        scoresJson: { A: 1 },
        finalized: false
    });
    await redis.set('avaliacoes_arquivada-2', [{
        inscriptionId: 'arquivada-2',
        evaluatorEmail: 'Terceiro@exemplo.org',
        scoresJson: { A: 2 },
        finalized: true
    }]);
    await store.save({
        inscriptionId: 'migrada-3',
        evaluatorEmail: 'primeiro@exemplo.org',
        scoresJson: { A: 2 },
        finalized: true
    });
    await redis.set('avaliacoes_migrada-3', [{
        inscriptionId: 'migrada-3',
        evaluatorEmail: 'primeiro@exemplo.org',
        scoresJson: { A: 2 },
        finalized: true
    }]);

    const finalizadas = await store.getAllFinalized();
    assert.deepEqual(
        finalizadas.map(record => `${record.inscriptionId}:${record.evaluatorEmail}`).sort(),
        ['arquivada-2:terceiro@exemplo.org', 'ativa-1:primeiro@exemplo.org', 'migrada-3:primeiro@exemplo.org']
    );
});
