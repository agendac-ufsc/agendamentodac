const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { resolveRequiredEvaluationCount, contarAvaliadoresComDireitoAVoto, obterAvaliacoesContadas } = require('./evaluation-threshold');
const { isReadOnlyEvaluator } = require('./evaluator-auth');

const html = fs.readFileSync(path.join(__dirname, 'avaliador.html'), 'utf8');
const renderFunction = html.match(/function renderClassificacaoList\(\)\s*\{[\s\S]*?\n\}/);
const sequenceFunctionNames = [
    'criterioBloqueado',
    'obterPrimeiroCriterioPendente',
    'renderEtapaAvaliacao',
    'centralizarEtapaAvaliacao',
    'centralizarOpcoesRubrica'
];

function extractFunction(name) {
    const functionSource = html.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(functionSource, `${name}() deve existir no painel`);
    return functionSource[0];
}

function createSequentialEvaluationFlow(scoresSalvos = {}) {
    const keys = [
        '__nivel_avaliacao',
        '__nivel_avaliacao_812',
        '__nivel_avaliacao_813',
        '__nivel_avaliacao_814',
        '__nivel_avaliacao_815',
        '__nivel_avaliacao_818'
    ];
    const nodes = {};
    const context = {
        CHAVES_RUBRICA_NIVEIS: keys,
        RUBRICA_NIVEL_ID: keys[0],
        RUBRICA_NIVEL_ID_812: keys[1],
        ehRubricaDeNiveis: () => true,
        criterioTemNotaValida: (scores, key) => [0, 1, 2].includes(Number(scores?.[key])),
        obterSufixoRubrica: key => key === keys[0] ? '811' : key.replace('__nivel_avaliacao_', ''),
        estaCorrigindoDesclassificacao: () => false,
        obterScoresSalvosAvaliadorAtual: () => scoresSalvos,
        requestAnimationFrame: callback => callback(),
        document: {
            getElementById: id => nodes[id] || null
        }
    };
    const source = sequenceFunctionNames.map(extractFunction).join('\n');
    const functions = vm.runInNewContext(`${source}\n({ criterioBloqueado, obterPrimeiroCriterioPendente, renderEtapaAvaliacao, centralizarEtapaAvaliacao, centralizarOpcoesRubrica })`, context);
    return { functions, keys, nodes };
}

function renderClassificacoes({
    viewerEmail,
    scoresCache,
    myAssessmentsCache = [],
    allFinalizedAssessmentsCache = [],
    proposals,
    avaliacoesNecessarias = 3,
    viewerCanDeleteInscricoes = false
}) {
    const nodes = {
        classificacaoRows: { innerHTML: '', querySelectorAll: () => [] },
        classificacaoTabCount: { textContent: '' },
        classificacaoTotal: { textContent: '' },
        rankingDeleteHeading: { hidden: true },
        btnGerarPdfHomologadas: { hidden: true }
    };
    const context = {
        document: { getElementById: id => nodes[id] || null },
        RUBRICA_NIVEL_ID: '__nivel_avaliacao',
        RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
        viewerEmail,
        viewerCanDeleteInscricoes,
        scoresCache,
        myAssessmentsCache,
        allFinalizedAssessmentsCache,
        allUnificados: proposals,
        avaliacoesNecessarias,
        obterPropostasEmOrdem: () => proposals,
        obterNumeroProposta: () => '42',
        calcularPontuacaoObtida: scores => Number(scores?.points || 0),
        escapeHtml: valor => String(valor ?? ''),
        escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;'),
        formatarPontuacao: valor => String(valor)
    };

    const helpers = [
        extractFunction('obterCriterioEliminatorioReprovado'),
        extractFunction('obterDesclassificacaoProposta'),
        extractFunction('obterClassificacoesAvaliadas'),
        extractFunction('obterTotalNecessarioAvaliacoes'),
        extractFunction('obterAvaliacoesContadas'),
        // Usa a implementação real: a completude é validada pelo servidor ao
        // finalizar, então um finalized=true gravado continua válido mesmo que a
        // rubrica ganhe critérios depois (um stub com `complete` esconderia o bug).
        extractFunction('avaliacaoFinalizada')
    ].join('\n');
    vm.runInNewContext(
        `${helpers}\n${renderFunction[0]}\nrenderClassificacaoList();`,
        context
    );
    return nodes;
}

const proposal = {
    primeiraEtapa: {
        id: 'proposal-42',
        evento: 'Proposta de teste',
        nome: 'Grupo de teste',
        numeroProposta: '42'
    }
};

test('agrupa as avaliações finalizadas e calcula a média das pontuações', () => {
    assert.ok(renderFunction, 'renderClassificacaoList() deve existir no painel');
    const ownAssessment = {
        evaluatorEmail: 'avaliadora@exemplo.invalid',
        inscriptionId: 'proposal-42',
        finalized: true,
        complete: true,
        scoresJson: { points: 8 },
        classification: 'Finalista'
    };
    const nodes = renderClassificacoes({
        viewerEmail: 'avaliadora@exemplo.invalid',
        proposals: [proposal],
        scoresCache: {
            'proposal-42': [
                ownAssessment,
                {
                    evaluatorEmail: 'outro@exemplo.invalid',
                    inscriptionId: 'proposal-42',
                    finalized: true,
                    complete: true,
                    scoresJson: { points: 6 },
                    classification: 'Seleção'
                },
                {
                    evaluatorEmail: 'terceiro@exemplo.invalid',
                    inscriptionId: 'proposal-42',
                    finalized: false,
                    scoresJson: { points: 90 }
                }
            ]
        },
        myAssessmentsCache: [ownAssessment]
    });

    assert.equal(nodes.classificacaoTabCount.textContent, '1');
    assert.equal(nodes.classificacaoTotal.textContent, '1');
    assert.match(nodes.classificacaoRows.innerHTML, /Proposta de teste/);
    assert.match(nodes.classificacaoRows.innerHTML, /class="proposal-score">\s*7/);
    assert.match(nodes.classificacaoRows.innerHTML, /2\/3 avaliações finalizadas/);
    assert.match(nodes.classificacaoRows.innerHTML, /data-saved-value="Finalista"/);
    assert.doesNotMatch(nodes.classificacaoRows.innerHTML, />23</);
});

test('o mínimo automático acompanha os avaliadores cadastrados e nunca fica abaixo de um', () => {
    assert.equal(resolveRequiredEvaluationCount({ mode: 'automatico', manualCount: 3, evaluatorCount: 1 }), 1);
    assert.equal(resolveRequiredEvaluationCount({ mode: 'automatico', manualCount: 3, evaluatorCount: 4 }), 4);
    assert.equal(resolveRequiredEvaluationCount({ mode: 'automatico', manualCount: 3, evaluatorCount: 0 }), 1);
});

test('somente leitura não conta no modo automático e não pode avaliar', () => {
    const avaliadores = [
        { email: 'tatiana.raquel@ufsc.br' },
        { email: 'oto.bezerra@ufsc.br' },
        { email: 'luciano.bueno@ufsc.br' },
        { email: 'alexandre.brandalise@ufsc.br' },
        { email: 'cristiano.mariano@grad.ufsc.br', somenteLeitura: true }
    ];
    assert.equal(contarAvaliadoresComDireitoAVoto(avaliadores), 4);
    assert.equal(contarAvaliadoresComDireitoAVoto([]), 0);
    assert.equal(contarAvaliadoresComDireitoAVoto(null), 0);
    assert.equal(contarAvaliadoresComDireitoAVoto([{ somenteLeitura: true }]), 0);
    assert.equal(
        resolveRequiredEvaluationCount({
            mode: 'automatico',
            manualCount: 3,
            evaluatorCount: contarAvaliadoresComDireitoAVoto(avaliadores)
        }),
        4
    );
    assert.equal(isReadOnlyEvaluator({ somenteLeitura: true }), true);
    assert.equal(isReadOnlyEvaluator({ email: 'tatiana.raquel@ufsc.br' }), false);
    assert.equal(isReadOnlyEvaluator(null), false);
});

test('obterAvaliacoesContadas pega só as N primeiras finalizadas, por data de finalização', () => {
    const avaliacoes = [
        { evaluatorEmail: 'a@exemplo.invalid', finalized: true, finalizedAt: '2026-11-03T00:00:00.000Z' },
        { evaluatorEmail: 'b@exemplo.invalid', finalized: true, finalizedAt: '2026-11-01T00:00:00.000Z' },
        { evaluatorEmail: 'c@exemplo.invalid', finalized: false, finalizedAt: '2026-11-01T00:00:00.000Z' },
        { evaluatorEmail: 'd@exemplo.invalid', finalized: true, finalizedAt: '2026-11-02T00:00:00.000Z' },
        { evaluatorEmail: 'e@exemplo.invalid', finalized: true, finalizedAt: '2026-11-04T00:00:00.000Z' },
        { evaluatorEmail: 'f@exemplo.invalid', finalized: true, finalizedAt: '2026-11-05T00:00:00.000Z' }
    ];
    const contadas = obterAvaliacoesContadas(avaliacoes, 4);
    assert.deepEqual(contadas.map(a => a.evaluatorEmail), [
        'b@exemplo.invalid', 'd@exemplo.invalid', 'a@exemplo.invalid', 'e@exemplo.invalid'
    ]);
    // Sem total válido, contam todas as finalizadas.
    assert.equal(obterAvaliacoesContadas(avaliacoes).length, 5);
});

test('só as N primeiras finalizadas entram na média e a extra não desclassifica', () => {
    const emails = [
        'tatiana.raquel@ufsc.br',
        'oto.bezerra@ufsc.br',
        'luciano.bueno@ufsc.br',
        'alexandre.brandalise@ufsc.br',
        'cristiano.mariano@grad.ufsc.br'
    ];
    const avaliacoes = emails.map((email, indice) => ({
        evaluatorEmail: email,
        inscriptionId: 'proposal-42',
        finalized: true,
        finalizedAt: `2026-11-0${indice + 1}T10:00:00.000Z`,
        scoresJson: indice < 4
            ? { __nivel_avaliacao: 2, points: 10 }
            : { __nivel_avaliacao: 0, points: 0 }
    }));
    const nodes = renderClassificacoes({
        viewerEmail: 'tatiana.raquel@ufsc.br',
        avaliacoesNecessarias: 4,
        proposals: [proposal],
        scoresCache: { 'proposal-42': avaliacoes },
        myAssessmentsCache: [avaliacoes[0]]
    });

    // Média das 4 primeiras (10); a 5ª, com zero no 8.1.1, não entra na média
    // e não desclassifica a proposta.
    assert.match(nodes.classificacaoRows.innerHTML, /class="proposal-score">\s*10/);
    assert.match(nodes.classificacaoRows.innerHTML, /4 avaliações finalizadas \(mínimo 4\)/);
    assert.doesNotMatch(nodes.classificacaoRows.innerHTML, /Reprovada/);
});

test('com 5 finalizadas e mínimo 4, a lista mostra 4/4 e a extra não reprova', () => {
    const slam = {
        primeiraEtapa: {
            id: '1789407362501',
            evento: 'Competição Estadual de Poesia Falada - Slam SC',
            nome: 'David da Silva Anjos',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const pendente = {
        primeiraEtapa: {
            id: 'pendente-1',
            evento: 'Evento pendente',
            nome: 'Grupo pendente',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const emails = [
        'tatiana.raquel@ufsc.br',
        'oto.bezerra@ufsc.br',
        'luciano.bueno@ufsc.br',
        'alexandre.brandalise@ufsc.br',
        'cristiano.mariano@grad.ufsc.br'
    ];
    const notas = {
        __nivel_avaliacao: 2,
        __nivel_avaliacao_812: 2,
        __nivel_avaliacao_813: 2,
        __nivel_avaliacao_814: 2,
        __nivel_avaliacao_815: 2,
        __nivel_avaliacao_818: 2
    };
    const zeros = {
        __nivel_avaliacao: 0,
        __nivel_avaliacao_812: 0,
        __nivel_avaliacao_813: 0,
        __nivel_avaliacao_814: 0,
        __nivel_avaliacao_815: 0,
        __nivel_avaliacao_818: 0
    };
    const scoresCache = {
        '1789407362501': emails.map((email, indice) => ({
            evaluatorEmail: email,
            inscriptionId: '1789407362501',
            finalized: true,
            finalizedAt: `2026-11-0${indice + 1}T10:00:00.000Z`,
            scoresJson: indice < 4 ? notas : zeros
        })),
        'pendente-1': []
    };
    const comoLuciano = renderListaAvaliacao({
        viewerEmail: 'luciano.bueno@ufsc.br',
        proposals: [slam, pendente],
        scoresCache,
        avaliacoesNecessarias: 4
    });
    const cardSlam = cardDaLista(
        comoLuciano.nodes.avaliacaoList.innerHTML,
        'COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC'
    );
    assert.match(cardSlam, /btn-avaliado/);
    assert.match(cardSlam, /Avaliado por mim/);
    assert.match(cardSlam, /4\/4 avaliações finalizadas/);
    assert.doesNotMatch(cardSlam, /Reprovada/);
});

test('avaliação extra aparece marcada como não contada na Votação', () => {
    const propostas = [
        { primeiraEtapa: { id: '1790885881925', evento: 'Canções de Ninar Combate', numeroProposta: '29' } }
    ];
    const emails = [
        'tatiana.raquel@ufsc.br',
        'oto.bezerra@ufsc.br',
        'luciano.bueno@ufsc.br',
        'alexandre.brandalise@ufsc.br',
        'cristiano.mariano@grad.ufsc.br'
    ];
    const scoresCache = {
        '1790885881925': emails.map((email, indice) => ({
            evaluatorEmail: email,
            inscriptionId: '1790885881925',
            finalized: true,
            finalizedAt: `2026-11-0${indice + 1}T10:00:00.000Z`,
            scoresJson: {
                __nivel_avaliacao: 2, __nivel_avaliacao_812: 2, __nivel_avaliacao_813: 2,
                __nivel_avaliacao_814: 2, __nivel_avaliacao_815: 2
            }
        }))
    };
    const { nodes, context } = renderVotacao({
        viewerEmail: 'tatiana.raquel@ufsc.br',
        proposals: propostas,
        scoresCache,
        avaliacoesNecessarias: 4
    });

    // A Tatiana é a 1ª das 4 que contam: sem marcação de extra.
    const linhaTatiana = linhaDaVotacao(nodes.votacaoRows.innerHTML, 'Canções de Ninar');
    assert.doesNotMatch(linhaTatiana, /extra · não contou/);

    // O Cristiano é o 5º a finalizar: a avaliação fica visível, mas marcada.
    context.alternarAbaVotacao('cristiano.mariano@grad.ufsc.br');
    const linhaCristiano = linhaDaVotacao(nodes.votacaoRows.innerHTML, 'Canções de Ninar');
    assert.match(linhaCristiano, /extra · não contou/);
});

test('o modo manual mantém o número fixo e a classificação exibe média com um avaliador', () => {
    assert.equal(resolveRequiredEvaluationCount({ mode: 'manual', manualCount: 2, evaluatorCount: 4 }), 2);
    const nodes = renderClassificacoes({
        viewerEmail: 'avaliadora@exemplo.invalid',
        avaliacoesNecessarias: 1,
        proposals: [proposal],
        scoresCache: {
            'proposal-42': [{
                evaluatorEmail: 'avaliadora@exemplo.invalid',
                inscriptionId: 'proposal-42',
                finalized: true,
                complete: true,
                scoresJson: { points: 8 }
            }]
        }
    });
    assert.match(nodes.classificacaoRows.innerHTML, /class="proposal-score">\s*8/);
    assert.match(nodes.classificacaoRows.innerHTML, /1 avaliação finalizada \(mínimo 1\)/);
});

test('mostra avaliações dos outros mesmo quando o avaliador atual ainda não avaliou a proposta', () => {
    const nodes = renderClassificacoes({
        viewerEmail: 'avaliadora@exemplo.invalid',
        proposals: [proposal],
        scoresCache: {
            'proposal-42': [{
                evaluatorEmail: 'outro@exemplo.invalid',
                inscriptionId: 'proposal-42',
                finalized: true,
                complete: true,
                scoresJson: { points: 12 }
            }]
        }
    });

    assert.equal(nodes.classificacaoTabCount.textContent, '1');
    assert.match(nodes.classificacaoRows.innerHTML, /class="proposal-score">\s*12/);
    assert.match(nodes.classificacaoRows.innerHTML, /disponível após sua avaliação/);
    assert.doesNotMatch(nodes.classificacaoRows.innerHTML, /ranking-classification-input/);
});

test('mostra a reprovação eliminatória no ranking e bloqueia classificação manual', () => {
    const nodes = renderClassificacoes({
        viewerEmail: 'outro@exemplo.invalid',
        proposals: [proposal],
        scoresCache: {
            'proposal-42': [{
                evaluatorEmail: 'avaliadora@exemplo.invalid',
                inscriptionId: 'proposal-42',
                finalized: true,
                complete: false,
                scoresJson: { __nivel_avaliacao_812: 0 },
                classification: 'Reprovada'
            }]
        }
    });

    assert.match(nodes.classificacaoRows.innerHTML, /class="proposal-score">\s*—/);
    assert.match(nodes.classificacaoRows.innerHTML, /Reprovada pelo item 8\.1\.2/);
    assert.match(nodes.classificacaoRows.innerHTML, /Reprovada · item 8\.1\.2/);
    assert.doesNotMatch(nodes.classificacaoRows.innerHTML, /ranking-classification-input/);
});

test('a lixeira da classificação só aparece para avaliador autorizado', () => {
    const common = {
        viewerEmail: 'avaliadora@exemplo.invalid',
        proposals: [proposal],
        scoresCache: {
            'proposal-42': [{
                evaluatorEmail: 'outro@exemplo.invalid',
                inscriptionId: 'proposal-42',
                finalized: true,
                complete: true,
                scoresJson: { points: 12 }
            }]
        }
    };

    const semPermissao = renderClassificacoes(common);
    assert.doesNotMatch(semPermissao.classificacaoRows.innerHTML, /ranking-delete-button/);
    assert.equal(semPermissao.rankingDeleteHeading.hidden, true);
    assert.equal(semPermissao.btnGerarPdfHomologadas.hidden, true);
    assert.match(html, /\.ranking-pdf-button\[hidden\]\{display:none\}/);

    const autorizado = renderClassificacoes({ ...common, viewerCanDeleteInscricoes: true });
    assert.match(autorizado.classificacaoRows.innerHTML, /ranking-delete-button/);
    assert.match(autorizado.classificacaoRows.innerHTML, /data-inscription-id="proposal-42"/);
    assert.equal(autorizado.rankingDeleteHeading.hidden, false);
    assert.equal(autorizado.btnGerarPdfHomologadas.hidden, false);
});

test('o PDF inclui aprovadas após o mínimo e reprovações eliminatórias imediatas', () => {
    const homologadas = vm.runInNewContext(
        `${extractFunction('obterInscricoesHomologadas')}\nobterInscricoesHomologadas(avaliadas)`,
        {
            avaliacoesNecessarias: 3,
            avaliadas: [
                { id: 'aprovada-parcial', quantidadeAvaliacoes: 2, desclassificacao: null },
                { id: 'aprovada-final', quantidadeAvaliacoes: 3, desclassificacao: null },
                { id: 'reprovada', quantidadeAvaliacoes: 1, desclassificacao: { item: '8.1.2' } }
            ]
        }
    );

    assert.deepEqual(
        Array.from(homologadas, item => item.id),
        ['aprovada-final', 'reprovada']
    );
});

test('não abre a pré-visualização do PDF sem permissão para excluir inscrições', async () => {
    let abasAbertas = 0;
    const gerarPdf = vm.runInNewContext(
        `${extractFunction('gerarPdfInscricoesHomologadas').replace(/^function /, 'async function ')}\ngerarPdfInscricoesHomologadas`,
        {
            viewerCanDeleteInscricoes: false,
            window: { open: () => { abasAbertas += 1; } }
        }
    );

    await gerarPdf();
    assert.equal(abasAbertas, 0);
});

test('gera PDF em tabela única e mantém desclassificadas ao final', async () => {
    let openedUrl = '';
    let outputType = '';
    let saveCalled = false;
    let optionsPdf = null;
    const tabelas = [];
    const previewWindow = {
        location: { replace: url => { openedUrl = url; } },
        close: () => {}
    };
    class MockJsPDF {
        constructor(options) {
            optionsPdf = options;
            this.internal = { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
        }
        setProperties() {}
        setFont() {}
        setFontSize() {}
        setTextColor() {}
        text() {}
        addPage() {}
        setPage() {}
        getNumberOfPages() { return 1; }
        autoTable(options) {
            tabelas.push(options);
            this.lastAutoTable = { finalY: options.startY + 20 };
            options.didDrawPage?.();
        }
        output(type) {
            outputType = type;
            return { type };
        }
        save() { saveCalled = true; }
    }
    const source = extractFunction('gerarPdfInscricoesHomologadas').replace(/^function /, 'async function ');
    const gerarPdf = vm.runInNewContext(source + '\n' + 'gerarPdfInscricoesHomologadas', {
        viewerCanDeleteInscricoes: true,
        window: {
            open: (url, target) => {
                assert.equal(url, 'about:blank');
                assert.equal(target, '_blank');
                return previewWindow;
            },
            jspdf: { jsPDF: MockJsPDF }
        },
        URL: { createObjectURL: blob => { assert.equal(blob.type, 'blob'); return 'blob:preview'; } },
        obterInscricoesHomologadas: () => [
            { id: 'approved-low', p: { evento: 'Projeto Alfa' }, quantidadeAvaliacoes: 3, pontuacao: 70, desclassificacao: null },
            { id: 'rejected', p: { evento: 'Projeto Reprovado' }, quantidadeAvaliacoes: 1, pontuacao: 0, desclassificacao: { item: '8.1.1', itens: ['8.1.1', '8.1.2'] } },
            { id: 'approved-high', p: { evento: 'Projeto Zulu' }, quantidadeAvaliacoes: 3, pontuacao: 90, desclassificacao: null },
            { id: 'approved-middle', p: { evento: 'Projeto Meio' }, quantidadeAvaliacoes: 3, pontuacao: 80, desclassificacao: null }
        ],
        showAvaliadorDialog: async () => {}
    });

    await gerarPdf();
    assert.equal(openedUrl, 'blob:preview');
    assert.equal(outputType, 'blob');
    assert.equal(saveCalled, false);
    assert.equal(previewWindow.opener, null);
    assert.equal(optionsPdf.orientation, 'portrait');
    assert.equal(tabelas.length, 1);
    assert.deepEqual(Array.from(tabelas[0].head[0]), ['Nome da Proposta', 'Status', 'Justificativa']);
    assert.deepEqual(
        Array.from(tabelas[0].body, row => Array.from(row)),
        [
            ['Projeto Zulu', 'Homologada', ''],
            ['Projeto Meio', 'Homologada', ''],
            ['Projeto Alfa', 'Homologada', ''],
            ['Projeto Reprovado', 'Desclassificada', 'Item 8.1.1 e 8.1.2']
        ]
    );
    assert.equal(tabelas[0].theme, 'grid');
    assert.deepEqual(Array.from(tabelas[0].headStyles.fillColor), [255, 255, 255]);
    assert.equal(tabelas[0].columnStyles[1].halign, 'center');
    assert.equal(tabelas[0].styles.fontSize, 11);
    assert.equal(tabelas[0].headStyles.fontSize, 11);
});
test('justificativa reúne todos os itens eliminatórios', () => {
    const source = extractFunction('obterDesclassificacaoProposta');
    const resultado = vm.runInNewContext(source + '\n' + 'obterDesclassificacaoProposta(avaliacoes)', {
        RUBRICA_NIVEL_ID: '__nivel_avaliacao',
        RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
        avaliacoes: [
            { scoresJson: { __nivel_avaliacao: 0, __nivel_avaliacao_812: 0 } },
            { scoresJson: { __nivel_avaliacao_812: 0 } }
        ]
    });
    assert.equal(resultado.item, '8.1.1');
    assert.deepEqual(Array.from(resultado.itens), ['8.1.1', '8.1.2']);
});

test('somente o primeiro critério fica acessível logo de primeira e os seguintes liberam em sequência', () => {
    const { functions, keys } = createSequentialEvaluationFlow();

    assert.equal(functions.criterioBloqueado(keys[0], {}), false);
    assert.equal(functions.criterioBloqueado(keys[1], {}), true);
    assert.equal(functions.criterioBloqueado(keys[2], {}), true);
    assert.equal(functions.obterPrimeiroCriterioPendente({}), keys[0]);

    const firstScoreSaved = { [keys[0]]: 0 };
    assert.equal(functions.criterioBloqueado(keys[1], firstScoreSaved), false);
    assert.equal(functions.criterioBloqueado(keys[2], firstScoreSaved), true);
    assert.equal(functions.obterPrimeiroCriterioPendente(firstScoreSaved), keys[1]);

    const secondScoreOnly = { [keys[1]]: 1 };
    assert.equal(functions.criterioBloqueado(keys[1], secondScoreOnly), true);
    assert.equal(functions.criterioBloqueado(keys[2], secondScoreOnly), true);

    const secondScoreSaved = { ...firstScoreSaved, [keys[1]]: 1 };
    assert.equal(functions.criterioBloqueado(keys[2], secondScoreSaved), false);
    assert.equal(functions.criterioBloqueado(keys[3], secondScoreSaved), true);
    assert.equal(functions.obterPrimeiroCriterioPendente(secondScoreSaved), keys[2]);

    const thirdScoreSaved = { ...secondScoreSaved, [keys[2]]: 2 };
    assert.equal(functions.criterioBloqueado(keys[3], thirdScoreSaved), false);
    assert.equal(functions.criterioBloqueado(keys[4], thirdScoreSaved), true);
    assert.equal(functions.obterPrimeiroCriterioPendente(thirdScoreSaved), keys[3]);
});

test('selecionar não atende em 8.1.1 ou 8.1.2 salva a reprovação imediatamente', () => {
    function selecionarNivel(criterionKey, value) {
        const scores = {};
        const saves = [];
        const context = {
            RUBRICA_NIVEL_ID: '__nivel_avaliacao',
            RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
            currentAvaliacaoIndex: 0,
            currentAvaliacaoScores: scores,
            allUnificados: [{ primeiraEtapa: { id: 'proposal-42' } }],
            desclassificacaoAutomaticaEmAndamento: null,
            estaCorrigindoDesclassificacao: () => false,
            criterioBloqueado: () => false,
            obterScoresSalvosAvaliadorAtual: () => ({}),
            obterSufixoRubrica: key => key.replace('__nivel_avaliacao', ''),
            obterEstadoRubrica: () => ({}),
            document: { getElementById: () => ({ dataset: { savedValue: '' } }) },
            renderAvaliacaoList: () => {},
            salvarAvaliacao: key => saves.push(key)
        };
        const helpers = [
            extractFunction('obterCriterioEliminatorioReprovado'),
            extractFunction('setRubricaNivel')
        ].join('\n');
        const functions = vm.runInNewContext(
            `${helpers}\n({ setRubricaNivel })`,
            context
        );

        functions.setRubricaNivel(criterionKey, 'A', value, 'Não atende o critério');
        return { saves, scores, pending: context.desclassificacaoAutomaticaEmAndamento };
    }

    const item811 = selecionarNivel('__nivel_avaliacao', 0);
    const item812 = selecionarNivel('__nivel_avaliacao_812', 0);
    const atendeParcialmente = selecionarNivel('__nivel_avaliacao', 1);

    assert.deepEqual(item811.saves, ['__nivel_avaliacao']);
    assert.equal(item811.pending, 'proposal-42:__nivel_avaliacao');
    assert.deepEqual(item812.saves, ['__nivel_avaliacao_812']);
    assert.equal(item812.pending, 'proposal-42:__nivel_avaliacao_812');
    assert.deepEqual(atendeParcialmente.saves, []);
});

test('bloqueia as rubricas após reprovação eliminatória salva ou recém-selecionada', () => {
    const source = [
        extractFunction('obterCriterioEliminatorioReprovado'),
        extractFunction('obterDesclassificacaoProposta'),
        extractFunction('podeContinuarAvaliacao')
    ].join('\n');
    const functions = vm.runInNewContext(
        `${source}\n({ podeContinuarAvaliacao })`,
        {
            RUBRICA_NIVEL_ID: '__nivel_avaliacao',
            RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812'
        }
    );

    assert.equal(functions.podeContinuarAvaliacao([], { __nivel_avaliacao: 0 }), false);
    assert.equal(functions.podeContinuarAvaliacao([
        { scoresJson: { __nivel_avaliacao_812: 0 } }
    ], { __nivel_avaliacao: 2 }), false);
    assert.equal(functions.podeContinuarAvaliacao([], { __nivel_avaliacao: 1 }), true);
    assert.equal(functions.podeContinuarAvaliacao([], {}), true);
    assert.equal(functions.podeContinuarAvaliacao(
        [{ scoresJson: { __nivel_avaliacao: 0 } }],
        { __nivel_avaliacao: 0 },
        { __nivel_avaliacao: 0 }
    ), true);
    assert.equal(functions.podeContinuarAvaliacao(
        [{ scoresJson: { __nivel_avaliacao: 0 } }],
        { __nivel_avaliacao: 2 },
        { __nivel_avaliacao: 2 }
    ), false);
});

test('durante a correção, libera apenas o item eliminatório reprovado pelo avaliador', () => {
    const { functions, keys } = createSequentialEvaluationFlow();
    const scoresSalvos = { [keys[0]]: 0 };
    assert.equal(functions.criterioBloqueado(keys[0], scoresSalvos, true), false);
    assert.equal(functions.criterioBloqueado(keys[1], scoresSalvos, true), true);
    assert.equal(functions.criterioBloqueado(keys[2], scoresSalvos, true), true);

    const itemCorrigivel = functions.renderEtapaAvaliacao(
        scoresSalvos,
        keys[0],
        '<button>Editar</button>',
        true
    );
    const itemBloqueado = functions.renderEtapaAvaliacao(
        scoresSalvos,
        keys[2],
        '<button>Avaliar</button>',
        true
    );
    assert.match(itemCorrigivel, /aria-disabled="false"/);
    assert.match(itemBloqueado, /class="drawer-criterion-step is-locked"/);
});

test('mostra visual bloqueado e impede interação até o critério anterior ser salvo', () => {
    const { functions, keys } = createSequentialEvaluationFlow();
    const htmlBloqueado = functions.renderEtapaAvaliacao({}, keys[2], '<button>Avaliar</button>');
    const htmlLiberado = functions.renderEtapaAvaliacao({ [keys[0]]: 2, [keys[1]]: 1 }, keys[2], '<button>Avaliar</button>');

    assert.match(htmlBloqueado, /class="drawer-criterion-step is-locked"/);
    assert.match(htmlBloqueado, /aria-disabled="true" inert/);
    assert.match(htmlBloqueado, /Salve os critérios anteriores para liberar este item/);
    assert.match(htmlLiberado, /class="drawer-criterion-step"/);
    assert.match(htmlLiberado, /aria-disabled="false"/);
    assert.doesNotMatch(htmlLiberado, /\sinert/);
});

test('centraliza o próximo critério liberado após salvá-lo', () => {
    const scoresSalvos = { '__nivel_avaliacao': 2 };
    const { functions, keys, nodes } = createSequentialEvaluationFlow(scoresSalvos);
    const etapa = { scrollIntoView: options => { etapa.scrollOptions = options; } };
    nodes['criterion-step-812'] = etapa;

    functions.centralizarEtapaAvaliacao(keys[1]);

    assert.equal(etapa.scrollOptions.behavior, 'smooth');
    assert.equal(etapa.scrollOptions.block, 'center');
    assert.equal(etapa.scrollOptions.inline, 'nearest');
});

test('centraliza as três opções no viewport quando a gaveta é aberta', () => {
    const { functions, keys, nodes } = createSequentialEvaluationFlow();
    const opcoes = { hidden: false, scrollIntoView: options => { opcoes.scrollOptions = options; } };
    nodes['rubricOptions-812'] = opcoes;

    functions.centralizarOpcoesRubrica(keys[1]);

    assert.equal(opcoes.scrollOptions.behavior, 'smooth');
    assert.equal(opcoes.scrollOptions.block, 'center');
    assert.equal(opcoes.scrollOptions.inline, 'nearest');

    const toggleFunction = extractFunction('toggleRubricaOpcoes');
    const editFunction = extractFunction('iniciarEdicaoRubrica');
    assert.match(toggleFunction, /if \(abrindo\) centralizarOpcoesRubrica\(criterionKey\)/);
    assert.match(editFunction, /centralizarOpcoesRubrica\(criterionKey\)/);
});

test('move inscrições canceladas para a aba própria e mantém as ativas na fila', () => {
    const proposals = [
        { primeiraEtapa: { id: 'proposal-42', evento: 'Cancelada' } },
        { primeiraEtapa: { id: 'proposal-43', evento: 'Ativa' } },
        { primeiraEtapa: { email: 'legacy@example.invalid', evento: 'Legada' } },
        { primeiraEtapa: { evento: 'Sem identificador' } }
    ];
    const context = {
        allUnificados: proposals,
        inscricoesCanceladasAvaliador: new Set(['proposal-42'])
    };
    const helpers = vm.runInNewContext([
        extractFunction('obterIdInscricaoAvaliador'),
        extractFunction('obterInscricoesAtivas'),
        extractFunction('obterInscricoesCanceladas')
    ].join('\n') + '\n({ obterIdInscricaoAvaliador, obterInscricoesAtivas, obterInscricoesCanceladas })', context);
    const idsAtivos = Array.from(helpers.obterInscricoesAtivas(), item => helpers.obterIdInscricaoAvaliador(item));
    const idsCancelados = Array.from(helpers.obterInscricoesCanceladas(), item => helpers.obterIdInscricaoAvaliador(item));

    assert.deepEqual(idsAtivos, ['proposal-43', 'legacy@example.invalid', '']);
    assert.deepEqual(idsCancelados, ['proposal-42']);
    assert.equal(proposals.length, 4, 'a separação visual não apaga os registros');
    assert.match(html, /id="tabBtnCanceladas"/);
    assert.match(html, /id="btnCancelarInscricoesAvaliador"/);
});

test('encaminha a API de inscrições canceladas para o servidor do projeto', () => {
    const configPath = path.join(__dirname, '..', '..', 'vercel.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(config.routes.some(route => route.src === '^/api/evaluator/cancelled-inscriptions$' && route.dest === '/api/[...path].js'));
});

test('remove metadados e contagens da prévia e do PDF de resultados', () => {
    assert.doesNotMatch(html, /pdfResultadoDataPreview|ranking-pdf-page-meta|DAC\/UFSC · Gerado em|dataGeracao|pdfResultadoResumoPreview/);
    assert.doesNotMatch(extractFunction('abrirModalPdfResultados'), /Homologadas:|Desclassificadas:/);
    assert.doesNotMatch(extractFunction('gerarPdfInscricoesHomologadas'), /Homologadas:|Desclassificadas:/);
});

test('lápis de edição dos títulos dos critérios só aparece com permissão de exclusão ativa', () => {
    const renderHeader = (viewerCanDeleteInscricoes, editingCriterionTitleKey = null, customTitle = null) => {
        const context = {
            viewerCanDeleteInscricoes,
            editingCriterionTitleKey,
            editingCriterionTitulo: customTitle || '8.1.1 Título padrão',
            savingCriterionTitleKey: null,
            CRITERION_TITLES_DEFAULT: {
                __nivel_avaliacao: '8.1.1 Título padrão'
            },
            criterionTitles: {
                __nivel_avaliacao: customTitle || '8.1.1 Título padrão'
            },
            obterSufixoRubrica: () => '811',
            escapeHtml: valor => String(valor ?? ''),
            escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;')
        };
        const source = [
            extractFunction('obterTituloCriterio'),
            extractFunction('renderCriterionHeader')
        ].join('\n');
        const helpers = vm.runInNewContext(`${source}\n({ obterTituloCriterio, renderCriterionHeader })`, context);
        return helpers.renderCriterionHeader('__nivel_avaliacao');
    };

    const semPermissao = renderHeader(false);
    assert.match(semPermissao, /8\.1\.1 Título padrão/);
    assert.doesNotMatch(semPermissao, /drawer-criterion-edit-btn/);

    const semPermissaoMesmoEditando = renderHeader(false, '__nivel_avaliacao');
    assert.doesNotMatch(semPermissaoMesmoEditando, /drawer-criterion-input/);

    const comPermissao = renderHeader(true, null, '8.1.1 Título atualizado');
    assert.match(comPermissao, /8\.1\.1 Título atualizado/);
    assert.match(comPermissao, /drawer-criterion-edit-btn/);

    const modoEdicao = renderHeader(true, '__nivel_avaliacao', '8.1.1 Título atualizado');
    assert.match(modoEdicao, /id="criterionTitleInput-811"/);
    assert.match(modoEdicao, /value="8\.1\.1 Título atualizado"/);
    assert.match(modoEdicao, /Salvar/);
});

test('encaminha a API de títulos dos critérios para o servidor do projeto', () => {
    const configPath = path.join(__dirname, '..', '..', 'vercel.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(config.routes.some(route => route.src === '^/api/criteria/titles$' && route.dest === '/api/[...path].js'));
    assert.ok(config.routes.some(route => route.src === '^/api/criteria/details$' && route.dest === '/api/[...path].js'));
    assert.ok(config.routes.some(route => route.src === '^/api/criteria/custom$' && route.dest === '/api/[...path].js'));
    assert.ok(config.routes.some(route => route.src === '^/api/criteria/order$' && route.dest === '/api/[...path].js'));
    assert.ok(config.routes.some(route => route.src === '^/api/criteria/removed$' && route.dest === '/api/[...path].js'));
});

test('aba Critérios só aparece para avaliador autorizado e exibe títulos, ordem e exclusão; ao editar, permite editar o texto do critério', () => {
    assert.match(html, /id="tabBtnCriterios"[^>]*hidden/);
    assert.match(html, /id="painelCriterios"[^>]*hidden/);
    assert.match(html, /select\.drawer-criterion-notes-input\{min-height:0;height:38px/);

    const runTabRender = (viewerCanDeleteInscricoes, overrides = {}) => {
        const container = { innerHTML: '' };
        const context = {
            viewerCanDeleteInscricoes,
            customCriteria: [{ key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: 'Texto fixo do critério' }],
            criterionOrder: ['__nivel_avaliacao_custom_1', '__nivel_avaliacao', '__nivel_avaliacao_812'],
            removedCriteria: [],
            editingCriterionTitleKey: null,
            editingCriterionTitulo: '',
            editingCriterionTexto: '',
            editingCriterionBlocos: [],
            criterionDetails: {},
            BLOCOS_PADRAO_CRITERIO: {
                __nivel_avaliacao: ['destaque'],
                __nivel_avaliacao_812: ['viabilidade'],
                __nivel_avaliacao_813: ['documentos'],
                __nivel_avaliacao_814: ['relevancia'],
                __nivel_avaliacao_815: ['gratuidade'],
                __nivel_avaliacao_818: ['acessibilidade']
            },
            BLOCOS_DADOS_CRITERIO: [
                { id: 'destaque', titulo: 'Área/segmento e finalidade' },
                { id: 'viabilidade', titulo: 'Local e sinopse' },
                { id: 'documentos', titulo: 'Documentos e uploads' },
                { id: 'relevancia', titulo: 'Relevância cultural e impacto social' },
                { id: 'gratuidade', titulo: 'Gratuidade do evento' },
                { id: 'acessibilidade', titulo: 'Acessibilidade comunicacional' }
            ],
            savingCriterionTitleKey: null,
            CHAVES_RUBRICA_NIVEIS: ['__nivel_avaliacao', '__nivel_avaliacao_812'],
            RUBRICA_NIVEL_ID: '__nivel_avaliacao',
            RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
            RUBRICA_NIVEL_ID_813: '__nivel_avaliacao_813',
            RUBRICA_NIVEL_ID_814: '__nivel_avaliacao_814',
            RUBRICA_NIVEL_ID_815: '__nivel_avaliacao_815',
            RUBRICA_NIVEL_ID_818: '__nivel_avaliacao_818',
            RUBRICA_CUSTOM_PREFIX: '__nivel_avaliacao_custom_',
            CRITERION_TITLES_DEFAULT: {
                __nivel_avaliacao: '8.1.1 Título padrão',
                __nivel_avaliacao_812: '8.1.2 Título padrão'
            },
            criterionTitles: {},
            document: { getElementById: id => (id === 'criteriosTabContent' ? container : null) },
            escapeHtml: valor => String(valor ?? ''),
            escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;'),
            ...overrides
        };
        const source = [
            extractFunction('ehCriterioCustomizado'),
            extractFunction('ehCriterioAcessivelDePrimeira'),
            extractFunction('obterOrdemCriterios'),
            extractFunction('obterSufixoRubrica'),
            extractFunction('obterTituloCriterio'),
            extractFunction('obterBlocosCriterio'),
            extractFunction('obterBlocosEdicaoCriterio'),
            extractFunction('renderCriterionHeader'),
            extractFunction('renderCriteriosTab')
        ].join('\n');
        const helpers = vm.runInNewContext(`${source}\n({ renderCriteriosTab })`, context);
        helpers.renderCriteriosTab();
        return container.innerHTML;
    };

    assert.equal(runTabRender(false), '');

    const htmlAutorizado = runTabRender(true);
    assert.match(htmlAutorizado, /Critério Extra/);
    assert.match(htmlAutorizado, /8\.1\.1 Título padrão/);
    assert.match(htmlAutorizado, /8\.1\.2 Título padrão/);
    assert.match(htmlAutorizado, /Subir/);
    assert.match(htmlAutorizado, /Descer/);
    assert.match(htmlAutorizado, /primeiro critério fica acessível logo de primeira/);
    assert.doesNotMatch(htmlAutorizado, /Liberação:/);
    assert.doesNotMatch(htmlAutorizado, /criteria-access-select/);
    assert.doesNotMatch(htmlAutorizado, /Acessível logo de primeira/);
    assert.doesNotMatch(htmlAutorizado, /Após os critérios anteriores/);
    assert.match(htmlAutorizado, /removerCriterio\('__nivel_avaliacao'\)/);
    assert.match(htmlAutorizado, /removerCriterio\('__nivel_avaliacao_custom_1'\)/);
    assert.doesNotMatch(htmlAutorizado, /drawer-criterion-notes-input/);

    const htmlSemRemovido = runTabRender(true, { removedCriteria: ['__nivel_avaliacao_812'] });
    assert.doesNotMatch(htmlSemRemovido, /8\.1\.2 Título padrão/);
    assert.match(htmlSemRemovido, /8\.1\.1 Título padrão/);
    assert.doesNotMatch(htmlAutorizado, /Clique aqui para avaliar/);

    const htmlComBloco = runTabRender(true, {
        customCriteria: [{ key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: '', bloco: 'destaque' }]
    });
    assert.match(htmlComBloco, /Bloco de dados: Área\/segmento e finalidade/);
    assert.doesNotMatch(htmlComBloco, /\(dados do 8\.1/);

    const htmlComBlocos = runTabRender(true, {
        customCriteria: [{ key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: '', blocos: ['destaque', 'viabilidade'] }]
    });
    assert.match(htmlComBlocos, /Blocos de dados: Área\/segmento e finalidade, Local e sinopse/);

    // Critério padrão mostra o bloco de sempre mesmo sem personalização salva.
    assert.match(htmlAutorizado, /Bloco de dados: Área\/segmento e finalidade/);

    const htmlEditandoPadrao = runTabRender(true, {
        editingCriterionTitleKey: '__nivel_avaliacao',
        editingCriterionTitulo: '8.1.1 Título padrão',
        editingCriterionTexto: 'Texto do 8.1.1',
        editingCriterionBlocos: ['destaque']
    });
    assert.match(htmlEditandoPadrao, /Texto do critério/);
    assert.match(htmlEditandoPadrao, /criterionTextoInput-/);
    assert.match(htmlEditandoPadrao, /Texto do 8\.1\.1/);
    assert.match(htmlEditandoPadrao, /Blocos de dados/);
    assert.match(htmlEditandoPadrao, /criterionBlocoSelect-/);
    assert.match(htmlEditandoPadrao, /value="destaque" selected/);
    assert.match(htmlEditandoPadrao, /Adicionar bloco/);

    const htmlEditando = runTabRender(true, {
        editingCriterionTitleKey: '__nivel_avaliacao_custom_1',
        editingCriterionTexto: 'Texto fixo do critério'
    });
    assert.match(htmlEditando, /Texto do critério/);
    assert.match(htmlEditando, /criterionTextoInput-/);
    assert.match(htmlEditando, /Texto fixo do critério/);
    assert.match(htmlEditando, /setEditingCriterionTexto/);
    assert.match(htmlEditando, /Blocos de dados/);
    assert.match(htmlEditando, /criterionBlocoSelect-/);
    assert.match(htmlEditando, /Documentos e uploads/);
    assert.doesNotMatch(htmlEditando, /\(dados do 8\.1/);
    assert.match(htmlEditando, /setEditingCriterionBloco/);
    assert.match(htmlEditando, /Adicionar bloco/);
    assert.match(htmlEditando, /adicionarBlocoCriterio/);
    assert.match(htmlEditando, /removerLinhaBlocoCriterio/);
});

test('critério novo pode exibir um ou mais blocos de dados da inscrição', () => {
    const context = {
        customCriteria: [
            { key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: '', blocos: ['destaque', 'viabilidade'] },
            { key: '__nivel_avaliacao_custom_2', title: 'Critério Antigo', texto: '', bloco: 'documentos' }
        ],
        BLOCOS_DADOS_CRITERIO: [
            { id: 'destaque', titulo: 'Área/segmento e finalidade' },
            { id: 'viabilidade', titulo: 'Local e sinopse' },
            { id: 'documentos', titulo: 'Documentos e uploads' },
            { id: 'relevancia', titulo: 'Relevância cultural e impacto social' },
            { id: 'gratuidade', titulo: 'Gratuidade do evento' },
            { id: 'acessibilidade', titulo: 'Acessibilidade comunicacional' }
        ],
        DOCUMENTOS_ITEM_813: ['testeCurriculoPessoaFisica'],
        criterionDetails: {},
        BLOCOS_PADRAO_CRITERIO: {
            __nivel_avaliacao: ['destaque'],
            __nivel_avaliacao_812: ['viabilidade'],
            __nivel_avaliacao_813: ['documentos'],
            __nivel_avaliacao_814: ['relevancia'],
            __nivel_avaliacao_815: ['gratuidade'],
            __nivel_avaliacao_818: ['acessibilidade']
        },
        obterDadosDestaqueDrawer: () => [['Área/segmento', 'Teatro'], ['Finalidade', 'Difusão cultural']],
        obterDadosViabilidadeDrawer: () => [['Local', 'Teatro Carmen Fossari']],
        obterDadosRelevanciaDrawer: () => [],
        obterDadosGratuidadeDrawer: () => [],
        obterDadosAcessibilidadeDrawer: () => [],
        obterDadosProjetosDrawer: () => [],
        renderCronogramaDrawer: () => '',
        renderDocumentosDrawer: () => '<div>Currículo do proponente</div>',
        escapeHtml: valor => String(valor ?? ''),
        renderValueAsHtml: valor => String(valor ?? ''),
        ehCriterioCustomizado: key => String(key || '').startsWith('__nivel_avaliacao_custom_'),
        RUBRICA_CUSTOM_PREFIX: '__nivel_avaliacao_custom_'
    };
    const source = [
        extractFunction('obterBlocosCriterio'),
        extractFunction('obterTextoCriterio'),
        extractFunction('renderBlocoDadosCriterio')
    ].join('\n');
    const helpers = vm.runInNewContext(`${source}\n({ obterBlocosCriterio, obterTextoCriterio, renderBlocoDadosCriterio })`, context);

    assert.equal(helpers.obterBlocosCriterio('__nivel_avaliacao_custom_1').join(','), 'destaque,viabilidade');
    assert.equal(helpers.obterBlocosCriterio('__nivel_avaliacao_custom_2').join(','), 'documentos');
    // Critério padrão sem personalização salva continua com o bloco de sempre.
    assert.equal(helpers.obterBlocosCriterio('__nivel_avaliacao').join(','), 'destaque');
    assert.equal(helpers.obterTextoCriterio('__nivel_avaliacao'), '');

    context.criterionDetails = { __nivel_avaliacao: { texto: 'Texto do 8.1.1', blocos: ['viabilidade'] } };
    assert.equal(helpers.obterBlocosCriterio('__nivel_avaliacao').join(','), 'viabilidade');
    assert.equal(helpers.obterTextoCriterio('__nivel_avaliacao'), 'Texto do 8.1.1');

    context.criterionDetails = { __nivel_avaliacao: { texto: '', blocos: [] } };
    assert.equal(helpers.obterBlocosCriterio('__nivel_avaliacao').join(','), '');

    context.criterionDetails = { __nivel_avaliacao: { texto: 'Só texto' } };
    assert.equal(helpers.obterBlocosCriterio('__nivel_avaliacao').join(','), 'destaque');
    assert.equal(helpers.obterTextoCriterio('__nivel_avaliacao'), 'Só texto');

    const htmlBloco = helpers.renderBlocoDadosCriterio('destaque', {});
    assert.match(htmlBloco, /Área\/segmento/);
    assert.match(htmlBloco, /Teatro/);
    assert.match(htmlBloco, /Difusão cultural/);

    assert.equal(helpers.renderBlocoDadosCriterio('', {}), '');
    assert.equal(helpers.renderBlocoDadosCriterio('inexistente', {}), '');

    const htmlDocumentos = helpers.renderBlocoDadosCriterio('documentos', {});
    assert.match(htmlDocumentos, /Currículo do proponente/);
});

test('botão + de adicionar critério só aparece para avaliador autorizado e critério extra exibe texto fixo e avaliação', () => {
    const runCustomRender = (viewerCanDeleteInscricoes, customCriteria = []) => {
        const context = {
            viewerCanDeleteInscricoes,
            customCriteria,
            editingCriterionTitleKey: null,
            editingCriterionTitulo: '',
            savingCriterionTitleKey: null,
            criterionDetails: {},
            BLOCOS_PADRAO_CRITERIO: {
                __nivel_avaliacao: ['destaque'],
                __nivel_avaliacao_812: ['viabilidade'],
                __nivel_avaliacao_813: ['documentos'],
                __nivel_avaliacao_814: ['relevancia'],
                __nivel_avaliacao_815: ['gratuidade'],
                __nivel_avaliacao_818: ['acessibilidade']
            },
            RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
            RUBRICA_NIVEL_ID_813: '__nivel_avaliacao_813',
            RUBRICA_NIVEL_ID_814: '__nivel_avaliacao_814',
            RUBRICA_NIVEL_ID_815: '__nivel_avaliacao_815',
            RUBRICA_NIVEL_ID_818: '__nivel_avaliacao_818',
            RUBRICA_CUSTOM_PREFIX: '__nivel_avaliacao_custom_',
            CRITERION_TITLES_DEFAULT: {},
            criterionTitles: {},
            BLOCOS_DADOS_CRITERIO: [
                { id: 'destaque', titulo: 'Área/segmento e finalidade' },
                { id: 'viabilidade', titulo: 'Local e sinopse' },
                { id: 'documentos', titulo: 'Documentos e uploads' },
                { id: 'relevancia', titulo: 'Relevância cultural e impacto social' },
                { id: 'gratuidade', titulo: 'Gratuidade do evento' },
                { id: 'acessibilidade', titulo: 'Acessibilidade comunicacional' }
            ],
            DOCUMENTOS_ITEM_813: [],
            obterDadosDestaqueDrawer: () => [['Área/segmento', 'Teatro']],
            obterDadosViabilidadeDrawer: () => [],
            obterDadosRelevanciaDrawer: () => [],
            obterDadosGratuidadeDrawer: () => [],
            obterDadosAcessibilidadeDrawer: () => [],
            obterDadosProjetosDrawer: () => [],
            renderCronogramaDrawer: () => '',
            renderDocumentosDrawer: () => '',
            renderValueAsHtml: valor => String(valor ?? ''),
            currentAvaliacaoScores: { __nivel_avaliacao_custom_1: 2, __nivel_avaliacao_custom_1_texto: 'Observação salva' },
            escapeHtml: valor => String(valor ?? ''),
            escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;'),
            renderEtapaAvaliacao: (_scores, key, content) => `<div data-step="${key}">${content}</div>`,
            renderEvaluationBlock: (_scores, key) => `<div data-eval="${key}">Não atende / Salvar</div>`
        };
        const source = [
            extractFunction('ehCriterioCustomizado'),
            extractFunction('obterSufixoRubrica'),
            extractFunction('obterTituloCriterio'),
            extractFunction('obterTextoCriterio'),
            extractFunction('obterBlocosCriterio'),
            extractFunction('renderBlocoDadosCriterio'),
            extractFunction('renderAddCriterionBar'),
            extractFunction('renderCriterionHeader'),
            extractFunction('renderCustomCriterionItem'),
            extractFunction('renderCustomCriteriaSection')
        ].join('\n');
        const helpers = vm.runInNewContext(`${source}\n({ renderAddCriterionBar, renderCustomCriteriaSection })`, context);
        return {
            bar: helpers.renderAddCriterionBar(),
            section: helpers.renderCustomCriteriaSection({ __nivel_avaliacao_custom_1_texto: 'Observação salva' })
        };
    };

    const semPermissao = runCustomRender(false, [{ key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: 'Texto fixo do critério' }]);
    assert.equal(semPermissao.bar, '');
    assert.match(semPermissao.section, /Critério Extra/);
    assert.match(semPermissao.section, /Texto fixo do critério/);
    assert.match(semPermissao.section, /drawer-criterion-notes-text/);
    assert.doesNotMatch(semPermissao.section, /drawer-criterion-notes-input/);
    assert.doesNotMatch(semPermissao.section, /<textarea/);
    assert.doesNotMatch(semPermissao.section, /Observação salva/);
    assert.match(semPermissao.section, /data-eval="__nivel_avaliacao_custom_1"/);
    assert.doesNotMatch(semPermissao.section, /drawer-criterion-edit-btn/);
    assert.doesNotMatch(semPermissao.section, /draggable="true"/);

    const comPermissao = runCustomRender(true, [{ key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: 'Texto fixo do critério' }]);
    assert.match(comPermissao.bar, /btn-add-criterion/);
    assert.match(comPermissao.bar, /Adicionar critério/);
    assert.match(comPermissao.section, /Texto fixo do critério/);
    assert.doesNotMatch(comPermissao.section, /<textarea/);
    assert.match(comPermissao.section, /iniciarEdicaoTituloCriterio/);
    assert.match(comPermissao.section, /removerCriterio\('__nivel_avaliacao_custom_1'\)/);
    assert.match(comPermissao.section, /draggable="true"/);
    assert.match(comPermissao.section, /fa-grip-vertical/);

    const comBloco = runCustomRender(true, [{ key: '__nivel_avaliacao_custom_1', title: 'Critério Extra', texto: 'Texto fixo do critério', blocos: ['destaque'] }]);
    assert.match(comBloco.section, /Texto fixo do critério/);
    assert.match(comBloco.section, /Área\/segmento/);
    assert.ok(comBloco.section.indexOf('Texto fixo do critério') < comBloco.section.indexOf('Área/segmento'), 'o texto fica acima dos blocos');
});

test('critério padrão exibe o bloco de sempre, o texto fixo e a avaliação; personalização troca o bloco', () => {
    const runBuiltinRender = (criterionDetails = {}) => {
        const context = {
            viewerCanDeleteInscricoes: true,
            customCriteria: [],
            editingCriterionTitleKey: null,
            editingCriterionTitulo: '',
            savingCriterionTitleKey: null,
            criterionDetails,
            BLOCOS_PADRAO_CRITERIO: {
                __nivel_avaliacao: ['destaque'],
                __nivel_avaliacao_812: ['viabilidade'],
                __nivel_avaliacao_813: ['documentos'],
                __nivel_avaliacao_814: ['relevancia'],
                __nivel_avaliacao_815: ['gratuidade'],
                __nivel_avaliacao_818: ['acessibilidade']
            },
            RUBRICA_NIVEL_ID: '__nivel_avaliacao',
            RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
            RUBRICA_NIVEL_ID_813: '__nivel_avaliacao_813',
            RUBRICA_NIVEL_ID_814: '__nivel_avaliacao_814',
            RUBRICA_NIVEL_ID_815: '__nivel_avaliacao_815',
            RUBRICA_NIVEL_ID_818: '__nivel_avaliacao_818',
            RUBRICA_CUSTOM_PREFIX: '__nivel_avaliacao_custom_',
            CRITERION_TITLES_DEFAULT: { __nivel_avaliacao: '8.1.1 Título padrão' },
            criterionTitles: {},
            BLOCOS_DADOS_CRITERIO: [
                { id: 'destaque', titulo: 'Área/segmento e finalidade' },
                { id: 'viabilidade', titulo: 'Local e sinopse' },
                { id: 'documentos', titulo: 'Documentos e uploads' },
                { id: 'relevancia', titulo: 'Relevância cultural e impacto social' },
                { id: 'gratuidade', titulo: 'Gratuidade do evento' },
                { id: 'acessibilidade', titulo: 'Acessibilidade comunicacional' }
            ],
            DOCUMENTOS_ITEM_813: [],
            obterDadosDestaqueDrawer: () => [['Área/segmento', 'Teatro']],
            obterDadosViabilidadeDrawer: () => [['Local', 'Teatro Carmen Fossari']],
            obterDadosRelevanciaDrawer: () => [],
            obterDadosGratuidadeDrawer: () => [],
            obterDadosAcessibilidadeDrawer: () => [],
            obterDadosProjetosDrawer: () => [],
            renderCronogramaDrawer: () => '',
            renderDocumentosDrawer: () => '',
            renderValueAsHtml: valor => String(valor ?? ''),
            escapeHtml: valor => String(valor ?? ''),
            escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;'),
            renderEtapaAvaliacao: (_scores, key, content) => `<div data-step="${key}">${content}</div>`,
            renderEvaluationBlock: (_scores, key) => `<div data-eval="${key}">Não atende / Salvar</div>`,
            ehRubricaDeNiveis: () => true
        };
        const source = [
            extractFunction('ehCriterioCustomizado'),
            extractFunction('obterSufixoRubrica'),
            extractFunction('obterTituloCriterio'),
            extractFunction('obterTextoCriterio'),
            extractFunction('obterBlocosCriterio'),
            extractFunction('renderBlocoDadosCriterio'),
            extractFunction('renderCriterionHeader'),
            extractFunction('renderBuiltinCriterionItem')
        ].join('\n');
        const helpers = vm.runInNewContext(`${source}\n({ renderBuiltinCriterionItem })`, context);
        return helpers.renderBuiltinCriterionItem('__nivel_avaliacao', {}, false, {});
    };

    const padrao = runBuiltinRender();
    assert.match(padrao, /8\.1\.1 Título padrão/);
    assert.match(padrao, /Área\/segmento/);
    assert.match(padrao, /Teatro/);
    assert.doesNotMatch(padrao, /drawer-criterion-notes-text/);
    assert.match(padrao, /data-eval="__nivel_avaliacao"/);

    const personalizado = runBuiltinRender({ __nivel_avaliacao: { texto: 'Texto do 8.1.1', blocos: ['viabilidade'] } });
    assert.match(personalizado, /Texto do 8\.1\.1/);
    assert.match(personalizado, /drawer-criterion-notes-text/);
    assert.match(personalizado, /Local/);
    assert.doesNotMatch(personalizado, /Área\/segmento/);
    assert.ok(personalizado.indexOf('Texto do 8.1.1') < personalizado.indexOf('Local'), 'o texto fica acima dos blocos');
});



test('avaliação finalizada antes de um critério novo continua finalizada mesmo sem nota no critério novo', () => {
    const context = {
        RUBRICA_NIVEL_ID: '__nivel_avaliacao',
        RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812'
    };
    const source = [
        extractFunction('obterCriterioEliminatorioReprovado'),
        extractFunction('avaliacaoFinalizada')
    ].join('\n');
    const { avaliacaoFinalizada } = vm.runInNewContext(
        `${source}\n({ avaliacaoFinalizada })`,
        context
    );

    // Finalizada em outubro/novembro, com os 6 critérios 8.1.x, sem o critério
    // personalizado criado depois: a rubrica atual a consideraria incompleta,
    // mas o finalized gravado (validado pelo servidor na época) continua valendo.
    const antiga = {
        finalized: true,
        scoresJson: {
            __nivel_avaliacao: 2,
            __nivel_avaliacao_812: 2,
            __nivel_avaliacao_813: 2,
            __nivel_avaliacao_814: 2,
            __nivel_avaliacao_815: 2,
            __nivel_avaliacao_818: 1
        }
    };
    assert.equal(avaliacaoFinalizada(antiga), true);
    assert.equal(avaliacaoFinalizada({ ...antiga, finalized: false }), false);
    assert.equal(avaliacaoFinalizada({ finalized: false, scoresJson: { __nivel_avaliacao_812: 0 } }), true);
    assert.equal(avaliacaoFinalizada({ finalized: true, scoresJson: {} }), true);
});

test('avaliação finalizada com a rubrica antiga continua na aba de avaliações', () => {
    const nodes = renderClassificacoes({
        viewerEmail: 'avaliadora@exemplo.invalid',
        proposals: [proposal],
        scoresCache: {
            'proposal-42': [{
                evaluatorEmail: 'outro@exemplo.invalid',
                inscriptionId: 'proposal-42',
                finalized: true,
                scoresJson: {
                    __nivel_avaliacao: 2,
                    __nivel_avaliacao_812: 1,
                    __nivel_avaliacao_813: 2,
                    __nivel_avaliacao_814: 2,
                    __nivel_avaliacao_815: 2,
                    __nivel_avaliacao_818: 1
                }
            }]
        }
    });

    assert.equal(nodes.classificacaoTabCount.textContent, '1');
    assert.match(nodes.classificacaoRows.innerHTML, /Proposta de teste/);
});

test('avaliação finalizada de inscrição arquivada aparece na aba mesmo sendo de outro avaliador', () => {
    const nodes = renderClassificacoes({
        viewerEmail: 'avaliadora@exemplo.invalid',
        proposals: [proposal],
        scoresCache: {},
        myAssessmentsCache: [],
        allFinalizedAssessmentsCache: [{
            evaluatorEmail: 'outro@exemplo.invalid',
            inscriptionId: 'arquivada-99',
            finalized: true,
            scoresJson: { points: 5 },
            inscriptionSnapshot: { evento: 'Proposta arquivada', nome: 'Grupo arquivado' }
        }]
    });

    assert.equal(nodes.classificacaoTabCount.textContent, '1');
    assert.match(nodes.classificacaoRows.innerHTML, /Proposta arquivada/);
});

// --- Lista principal: conclusão independe de quem avaliou ---

const conclusaoFunctionNames = [
    'obterCriterioEliminatorioReprovado',
    'obterDesclassificacaoProposta',
    'avaliacaoFinalizada',
    'obterIdInscricaoAvaliador',
    'obterInscricoesAtivas',
    'obterMinhaAvaliacao',
    'obterTotalNecessarioAvaliacoes',
    'obterAvaliacoesContadas',
    'obterConclusaoInscricao',
    'renderAvaliacaoList'
];

function renderListaAvaliacao({
    viewerEmail,
    proposals,
    scoresCache,
    avaliacoesNecessarias = 1
}) {
    const nodes = {
        searchAvalia: { value: '' },
        filterLocalAv: { value: '' },
        filterStatusAv: { value: '' },
        avaliacaoList: { innerHTML: '' },
        resultsCount: { textContent: '' }
    };
    const context = {
        document: { getElementById: id => nodes[id] || null },
        RUBRICA_NIVEL_ID: '__nivel_avaliacao',
        RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
        viewerEmail,
        scoresCache,
        allUnificados: proposals,
        avaliacoesNecessarias,
        openAvaliacaoIndex: null,
        inscricoesSelecionadasAvaliador: new Set(),
        inscricoesCanceladasAvaliador: new Set(),
        escapeHtml: valor => String(valor ?? ''),
        escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;'),
        // Auxiliares incidentais da renderização (não a lógica sob teste):
        // o botão/selo/ordem/filtro não dependem deles.
        atualizarControlesSelecaoAvaliador: () => {},
        renderInscricoesCanceladas: () => {},
        renderClassificacaoList: () => {},
        avaliacaoCompleta: () => true,
        calcularPontuacaoObtida: () => 10,
        formatarPontuacao: valor => String(valor),
        formatarPontuacaoMaxima: () => '12'
    };
    const source = conclusaoFunctionNames.map(extractFunction).join('\n');
    vm.runInNewContext(`${source}\nrenderAvaliacaoList();`, context);
    return { nodes, render: () => context.renderAvaliacaoList() };
}

function cardDaLista(html, nomeMaiusculo) {
    const cards = html.split('<div class="av-card');
    const card = cards.find(parte => parte.includes(`<h4>${nomeMaiusculo}</h4>`));
    assert.ok(card, `cartão de ${nomeMaiusculo} deve existir na lista`);
    return card;
}

const avaliacaoTatianaFinalizada = (id, finalizedAt) => ({
    evaluatorEmail: 'tatiana.raquel@ufsc.br',
    inscriptionId: id,
    finalized: true,
    finalizedAt,
    scoresJson: {
        __nivel_avaliacao: 2,
        __nivel_avaliacao_812: 2,
        __nivel_avaliacao_813: 2,
        __nivel_avaliacao_814: 2,
        __nivel_avaliacao_815: 2,
        __nivel_avaliacao_818: 2
    }
});

test('obterConclusaoInscricao conclui pelo número necessário, não por quem avaliou', () => {
    const context = {
        RUBRICA_NIVEL_ID: '__nivel_avaliacao',
        RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
        scoresCache: {
            'com-uma': [avaliacaoTatianaFinalizada('com-uma', '2026-10-20T00:00:00.000Z')],
            'sem-nenhuma': [],
            'abaixo-do-minimo': [avaliacaoTatianaFinalizada('abaixo-do-minimo', '2026-10-20T00:00:00.000Z')],
            'reprovada': [{
                evaluatorEmail: 'tatiana.raquel@ufsc.br',
                inscriptionId: 'reprovada',
                finalized: true,
                scoresJson: { __nivel_avaliacao: 2, __nivel_avaliacao_812: 0 }
            }]
        },
        avaliacoesNecessarias: 1,
        obterIdInscricaoAvaliador: item => String(item?.primeiraEtapa?.id || '')
    };
    const source = [
        extractFunction('obterCriterioEliminatorioReprovado'),
        extractFunction('obterDesclassificacaoProposta'),
        extractFunction('avaliacaoFinalizada'),
        extractFunction('obterTotalNecessarioAvaliacoes'),
        extractFunction('obterAvaliacoesContadas'),
        extractFunction('obterConclusaoInscricao')
    ].join('\n');
    const { obterConclusaoInscricao } = vm.runInNewContext(
        `${source}\n({ obterConclusaoInscricao })`,
        context
    );
    const item = id => ({ primeiraEtapa: { id } });

    assert.equal(obterConclusaoInscricao(item('com-uma')).concluida, true);
    assert.equal(obterConclusaoInscricao(item('sem-nenhuma')).concluida, false);
    assert.equal(obterConclusaoInscricao(item('reprovada')).concluida, true);
    assert.equal(
        obterConclusaoInscricao(item('com-uma')).atualizada,
        Date.parse('2026-10-20T00:00:00.000Z')
    );

    // Com mínimo 3, uma finalizada não basta; três bastam.
    context.avaliacoesNecessarias = 3;
    assert.equal(obterConclusaoInscricao(item('abaixo-do-minimo')).concluida, false);
    context.scoresCache['abaixo-do-minimo'] = [
        avaliacaoTatianaFinalizada('abaixo-do-minimo', '2026-10-20T00:00:00.000Z'),
        { ...avaliacaoTatianaFinalizada('abaixo-do-minimo', '2026-10-21T00:00:00.000Z'), evaluatorEmail: 'outro@exemplo.invalid' },
        { ...avaliacaoTatianaFinalizada('abaixo-do-minimo', '2026-10-22T00:00:00.000Z'), evaluatorEmail: 'terceiro@exemplo.invalid' }
    ];
    assert.equal(obterConclusaoInscricao(item('abaixo-do-minimo')).concluida, true);
});

test('lista principal mostra como Avaliado (verde) e desce a inscrição avaliada por outro avaliador', () => {
    const slam = {
        primeiraEtapa: {
            id: '1789407362501',
            evento: 'Competição Estadual de Poesia Falada - Slam SC',
            nome: 'David da Silva Anjos',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const pendente = {
        primeiraEtapa: {
            id: 'pendente-1',
            evento: 'Evento pendente',
            nome: 'Grupo pendente',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const rascunho = {
        primeiraEtapa: {
            id: 'rascunho-1',
            evento: 'Evento rascunho',
            nome: 'Grupo rascunho',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const { nodes, render } = renderListaAvaliacao({
        viewerEmail: 'cristiano.mariano@grad.ufsc.br',
        proposals: [slam, pendente, rascunho],
        scoresCache: {
            '1789407362501': [avaliacaoTatianaFinalizada('1789407362501', '2026-10-20T00:00:00.000Z')],
            'pendente-1': [],
            'rascunho-1': [
                avaliacaoTatianaFinalizada('rascunho-1', '2026-10-21T00:00:00.000Z'),
                {
                    evaluatorEmail: 'cristiano.mariano@grad.ufsc.br',
                    inscriptionId: 'rascunho-1',
                    finalized: false,
                    scoresJson: { __nivel_avaliacao: 2 }
                }
            ]
        }
    });
    const html = nodes.avaliacaoList.innerHTML;

    // Concluídas descem: a pendente fica antes das duas concluídas.
    assert.ok(
        html.indexOf('EVENTO PENDENTE') < html.indexOf('COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC'),
        'inscrição avaliada por outro avaliador deve descer para a base'
    );
    assert.ok(
        html.indexOf('EVENTO PENDENTE') < html.indexOf('EVENTO RASCUNHO'),
        'inscrição concluída por outro avaliador deve descer mesmo com rascunho próprio'
    );

    const cardSlam = cardDaLista(html, 'COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC');
    assert.match(cardSlam, /btn-avaliado/);
    assert.match(cardSlam, /Avaliado<\/span>/);
    assert.doesNotMatch(cardSlam, /btn-refresh/);
    assert.doesNotMatch(cardSlam, /Avaliado por mim/);

    const cardPendente = cardDaLista(html, 'EVENTO PENDENTE');
    assert.match(cardPendente, /btn-refresh/);
    assert.match(cardPendente, /Avaliar/);
    assert.match(cardPendente, /Pendente/);

    // Conclusão por outro avaliador vence o rascunho próprio ("Pronta para confirmar").
    const cardRascunho = cardDaLista(html, 'EVENTO RASCUNHO');
    assert.match(cardRascunho, /btn-avaliado/);
    assert.doesNotMatch(cardRascunho, /Pronta para confirmar/);

    assert.equal(nodes.resultsCount.textContent, 'Exibindo 3 de 3 inscrição(ões)');

    // Filtros passam a usar a conclusão (qualquer avaliador), não só a própria.
    nodes.filterStatusAv.value = 'avaliado';
    render();
    assert.equal(nodes.resultsCount.textContent, 'Exibindo 2 de 3 inscrição(ões)');
    assert.match(nodes.avaliacaoList.innerHTML, /COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC/);
    assert.doesNotMatch(nodes.avaliacaoList.innerHTML, /EVENTO PENDENTE/);

    nodes.filterStatusAv.value = 'pendente';
    render();
    assert.equal(nodes.resultsCount.textContent, 'Exibindo 1 de 3 inscrição(ões)');
    assert.match(nodes.avaliacaoList.innerHTML, /EVENTO PENDENTE/);
    assert.doesNotMatch(nodes.avaliacaoList.innerHTML, /COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC/);
});

test('com mínimo 2, avaliação de outro avaliador não conclui para mim, mas a minha desce para mim', () => {
    const slam = {
        primeiraEtapa: {
            id: '1789407362501',
            evento: 'Competição Estadual de Poesia Falada - Slam SC',
            nome: 'David da Silva Anjos',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const pendente = {
        primeiraEtapa: {
            id: 'pendente-1',
            evento: 'Evento pendente',
            nome: 'Grupo pendente',
            localNome: 'Teatro Carmen Fossari'
        }
    };
    const scoresCache = {
        '1789407362501': [avaliacaoTatianaFinalizada('1789407362501', '2026-10-20T00:00:00.000Z')],
        'pendente-1': []
    };

    // Para o Cristiano (ainda não avaliou): 1/2 não conclui — azul e pendente.
    const comoCristiano = renderListaAvaliacao({
        viewerEmail: 'cristiano.mariano@grad.ufsc.br',
        proposals: [slam, pendente],
        scoresCache,
        avaliacoesNecessarias: 2
    });
    const cardSlamCristiano = cardDaLista(
        comoCristiano.nodes.avaliacaoList.innerHTML,
        'COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC'
    );
    assert.match(cardSlamCristiano, /btn-refresh/);
    assert.match(cardSlamCristiano, /Pendente/);
    assert.match(cardSlamCristiano, /1\/2 avaliações finalizadas/);
    comoCristiano.nodes.filterStatusAv.value = 'avaliado';
    comoCristiano.render();
    assert.equal(comoCristiano.nodes.resultsCount.textContent, 'Exibindo 0 de 2 inscrição(ões)');

    // Para a Tatiana (avaliou): verde "Avaliado por mim" e desce, mesmo sem concluir.
    const comoTatiana = renderListaAvaliacao({
        viewerEmail: 'tatiana.raquel@ufsc.br',
        proposals: [slam, pendente],
        scoresCache,
        avaliacoesNecessarias: 2
    });
    const htmlTatiana = comoTatiana.nodes.avaliacaoList.innerHTML;
    assert.ok(
        htmlTatiana.indexOf('EVENTO PENDENTE') < htmlTatiana.indexOf('COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC'),
        'minha avaliação finalizada desce para mim mesmo sem atingir o mínimo'
    );
    const cardSlamTatiana = cardDaLista(htmlTatiana, 'COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC');
    assert.match(cardSlamTatiana, /btn-avaliado/);
    assert.match(cardSlamTatiana, /Avaliado por mim/);

    // Quando o Cristiano avalia também, 2/2 conclui para os dois.
    scoresCache['1789407362501'].push({
        evaluatorEmail: 'cristiano.mariano@grad.ufsc.br',
        inscriptionId: '1789407362501',
        finalized: true,
        finalizedAt: '2026-12-10T00:00:00.000Z',
        scoresJson: { __nivel_avaliacao: 2 }
    });
    comoCristiano.nodes.filterStatusAv.value = '';
    comoCristiano.render();
    const cardSlamConcluido = cardDaLista(
        comoCristiano.nodes.avaliacaoList.innerHTML,
        'COMPETIÇÃO ESTADUAL DE POESIA FALADA - SLAM SC'
    );
    assert.match(cardSlamConcluido, /btn-avaliado/);
    assert.match(cardSlamConcluido, /Avaliado por mim/);
});

// --- Aba Votação: notas por avaliador, colunas da rubrica atual ---

const votacaoFunctionNames = [
    'obterCriterioEliminatorioReprovado',
    'avaliacaoFinalizada',
    'obterChavesRubricaNiveis',
    'ehCriterioCustomizado',
    'obterTituloCriterio',
    'obterNumeroProposta',
    'obterPropostasEmOrdem',
    'obterNomeAvaliador',
    'obterTotalNecessarioAvaliacoes',
    'obterAvaliacoesContadas',
    'obterVotacaoPorAvaliador',
    'alternarAbaVotacao',
    'renderVotacaoTab',
    'criterioTemNotaValida',
    'ehRubricaDeNiveis',
    'defaultCriterios',
    'calcularPontuacaoObtida',
    'formatarPontuacao'
];

const chavesRubricaVotacao = [
    '__nivel_avaliacao',
    '__nivel_avaliacao_812',
    '__nivel_avaliacao_813',
    '__nivel_avaliacao_814',
    '__nivel_avaliacao_815',
    '__nivel_avaliacao_818'
];

function renderVotacao({
    viewerEmail,
    proposals,
    scoresCache,
    myAssessmentsCache = [],
    allFinalizedAssessmentsCache = [],
    avaliacoesNecessarias = 3
}) {
    const nodes = {
        votacaoSubtabs: { innerHTML: '' },
        votacaoHead: { innerHTML: '' },
        votacaoRows: { innerHTML: '' },
        votacaoTabCount: { textContent: '' }
    };
    const titulos = {
        __nivel_avaliacao: '8.1.1 Caráter artístico-cultural da proposta conforme descrito no item 5.5 deste edital.',
        __nivel_avaliacao_812: '8.1.2 Viabilidade técnica e adequação da proposta ao espaço público requerido.',
        __nivel_avaliacao_813: '8.1.3. Experiência do proponente no desenvolvimento de ações relacionadas ao projeto inscrito.',
        __nivel_avaliacao_814: '8.1.4. Relevância cultural e impacto social.',
        __nivel_avaliacao_815: '8.1.5. Gratuidade.',
        __nivel_avaliacao_818: '8.1.8. Utilização, por parte do (a) proponente, de recursos de acessibilidade comunicacional que possam contribuir com a ampliação do acesso e da inclusão.'
    };
    const context = {
        document: { getElementById: id => nodes[id] || null },
        CHAVES_RUBRICA_NIVEIS: chavesRubricaVotacao,
        RUBRICA_NIVEL_ID: '__nivel_avaliacao',
        RUBRICA_NIVEL_ID_812: '__nivel_avaliacao_812',
        RUBRICA_CUSTOM_PREFIX: '__nivel_avaliacao_custom_',
        CRITERION_TITLES_DEFAULT: titulos,
        criterionTitles: { ...titulos },
        customCriteria: [{
            key: '__nivel_avaliacao_custom_1796832883055_ps0v',
            title: 'Pontuação adicional - Acessibilidade comunicacional'
        }],
        // Espelha o estado ao vivo: o 8.1.8 foi removido da rubrica.
        removedCriteria: ['__nivel_avaliacao_818'],
        criterios: [{ peso: 0 }, { peso: 1 }, { peso: 2 }],
        viewerEmail,
        scoresCache,
        myAssessmentsCache,
        allFinalizedAssessmentsCache,
        allUnificados: proposals,
        avaliacoesNecessarias,
        escapeHtml: valor => String(valor ?? ''),
        escapeAttr: valor => String(valor ?? '').replace(/"/g, '&quot;')
    };
    const source = votacaoFunctionNames.map(extractFunction).join('\n');
    vm.runInNewContext(`let votacaoAvaliadorAtivo = null;\n${source}\nrenderVotacaoTab();`, context);
    return { nodes, context };
}

function linhaDaVotacao(html, nomeProposta) {
    const linha = html.split('</tr>').find(parte => parte.includes(nomeProposta));
    assert.ok(linha, `linha de ${nomeProposta} deve existir na votação`);
    return linha;
}

const avaliacaoFinalizadaTatiana = (id, scores) => ({
    evaluatorEmail: 'tatiana.raquel@ufsc.br',
    inscriptionId: id,
    finalized: true,
    finalizedAt: '2026-10-20T00:00:00.000Z',
    scoresJson: scores
});

test('aba Votação mostra sub-abas por avaliador com colunas da rubrica atual', () => {
    const propostas = [
        { primeiraEtapa: { id: '1789407362501', evento: 'Competição Estadual de Poesia Falada - Slam SC', numeroProposta: '27' } },
        { primeiraEtapa: { id: '1790885881925', evento: 'Canções de Ninar Combate', numeroProposta: '29' } },
        { primeiraEtapa: { id: '1793902508319', evento: 'GUAPA', numeroProposta: '32' } }
    ];
    const { nodes } = renderVotacao({
        viewerEmail: 'cristiano.mariano@grad.ufsc.br',
        proposals: propostas,
        scoresCache: {
            '1789407362501': [avaliacaoFinalizadaTatiana('1789407362501', {
                __nivel_avaliacao: 2, __nivel_avaliacao_812: 2, __nivel_avaliacao_813: 2,
                __nivel_avaliacao_814: 2, __nivel_avaliacao_815: 2, __nivel_avaliacao_818: 2
            })],
            '1790885881925': [avaliacaoFinalizadaTatiana('1790885881925', {
                __nivel_avaliacao: 2, __nivel_avaliacao_812: 2, __nivel_avaliacao_813: 2,
                __nivel_avaliacao_814: 2, __nivel_avaliacao_815: 1, __nivel_avaliacao_818: 0
            })],
            '1793902508319': [{
                evaluatorEmail: 'tatiana.raquel@ufsc.br',
                inscriptionId: '1793902508319',
                finalized: false,
                updatedAt: '2026-12-09T15:16:00.000Z',
                scoresJson: { __nivel_avaliacao: 2, __nivel_avaliacao_812: 2, __nivel_avaliacao_813: 2 }
            }]
        },
        allFinalizedAssessmentsCache: [{
            ...avaliacaoFinalizadaTatiana('1791222935326', {
                __nivel_avaliacao: 2, __nivel_avaliacao_812: 2, __nivel_avaliacao_813: 2,
                __nivel_avaliacao_814: 2, __nivel_avaliacao_815: 2, __nivel_avaliacao_818: 2
            }),
            inscriptionSnapshot: { evento: 'Gravação de performance para documentário - Madrigal UDESC' }
        }]
    });
    assert.equal(nodes.votacaoTabCount.textContent, '1');
    assert.match(nodes.votacaoSubtabs.innerHTML, /Tatiana/);
    assert.match(nodes.votacaoSubtabs.innerHTML, /4<\/span>/);

    // Colunas dinâmicas: o critério novo aparece e o removido (8.1.8) some.
    // O cabeçalho mostra o título completo do critério, como na planilha.
    assert.match(nodes.votacaoHead.innerHTML, /8\.1\.1 Caráter artístico-cultural/);
    assert.match(nodes.votacaoHead.innerHTML, /8\.1\.2 Viabilidade técnica/);
    assert.match(nodes.votacaoHead.innerHTML, /8\.1\.5\. Gratuidade/);
    assert.match(nodes.votacaoHead.innerHTML, /Pontuação adicional - Acessibilidade comunicacional/);
    assert.match(nodes.votacaoHead.innerHTML, /Pontuação total/);
    assert.doesNotMatch(nodes.votacaoHead.innerHTML, /8\.1\.8/);

    const html = nodes.votacaoRows.innerHTML;
    // Ordem por número da proposta; a arquivada (sem número) fica por último.
    assert.ok(html.indexOf('Slam SC') < html.indexOf('Canções de Ninar'));
    assert.ok(html.indexOf('Canções de Ninar') < html.indexOf('GUAPA'));
    assert.ok(html.indexOf('GUAPA') < html.indexOf('Madrigal UDESC'));

    const linhaSlam = linhaDaVotacao(html, 'Slam SC');
    assert.match(linhaSlam, /<td class="proposal-number">27<\/td>/);
    assert.match(linhaSlam, /<td class="proposal-score">—<\/td>/);
    assert.match(linhaSlam, /<td class="proposal-score">10<\/td>\s*$/);

    const linhaCancoes = linhaDaVotacao(html, 'Canções de Ninar');
    assert.match(linhaCancoes, /<td class="proposal-score">9<\/td>\s*$/);

    const linhaGuapa = linhaDaVotacao(html, 'GUAPA');
    assert.match(linhaGuapa, /em andamento/);
    assert.match(linhaGuapa, /<td class="proposal-score">6<\/td>\s*$/);

    const linhaMadrigal = linhaDaVotacao(html, 'Madrigal UDESC');
    assert.match(linhaMadrigal, /<td class="proposal-number">—<\/td>/);
    assert.match(linhaMadrigal, /<td class="proposal-score">10<\/td>\s*$/);
});

test('sub-aba troca o avaliador exibido na Votação', () => {
    const propostas = [
        { primeiraEtapa: { id: '1790885881925', evento: 'Canções de Ninar Combate', numeroProposta: '29' } }
    ];
    const scoresCache = {
        '1790885881925': [avaliacaoFinalizadaTatiana('1790885881925', {
            __nivel_avaliacao: 2, __nivel_avaliacao_812: 2, __nivel_avaliacao_813: 2,
            __nivel_avaliacao_814: 2, __nivel_avaliacao_815: 1, __nivel_avaliacao_818: 0
        })]
    };
    const { nodes, context } = renderVotacao({
        viewerEmail: 'cristiano.mariano@grad.ufsc.br',
        proposals: propostas,
        scoresCache
    });

    // Só a Tatiana avaliou: uma sub-aba, ativa por padrão.
    assert.equal(nodes.votacaoTabCount.textContent, '1');
    assert.match(nodes.votacaoRows.innerHTML, /Canções de Ninar/);

    // O Cristiano avalia a mesma proposta: passam a ser duas sub-abas, mas
    // a seleção fica na Tatiana (a aba que já estava aberta não muda sozinha).
    scoresCache['1790885881925'].push({
        evaluatorEmail: 'cristiano.mariano@grad.ufsc.br',
        inscriptionId: '1790885881925',
        finalized: true,
        finalizedAt: '2026-12-10T00:00:00.000Z',
        scoresJson: {
            __nivel_avaliacao: 2, __nivel_avaliacao_812: 1, __nivel_avaliacao_813: 2,
            __nivel_avaliacao_814: 2, __nivel_avaliacao_815: 2,
            __nivel_avaliacao_custom_1796832883055_ps0v: 1
        }
    });
    context.renderVotacaoTab();
    assert.equal(nodes.votacaoTabCount.textContent, '2');
    assert.match(nodes.votacaoSubtabs.innerHTML, /Cristiano/);
    assert.match(nodes.votacaoSubtabs.innerHTML, /Tatiana/);
    const linhaTatianaAntes = linhaDaVotacao(nodes.votacaoRows.innerHTML, 'Canções de Ninar');
    assert.match(linhaTatianaAntes, /<td class="proposal-score">9<\/td>\s*$/);

    context.alternarAbaVotacao('cristiano.mariano@grad.ufsc.br');
    const linhaCristiano = linhaDaVotacao(nodes.votacaoRows.innerHTML, 'Canções de Ninar');
    assert.match(linhaCristiano, /<td class="proposal-score">10<\/td>\s*$/);

    context.alternarAbaVotacao('tatiana.raquel@ufsc.br');
    const linhaTatiana = linhaDaVotacao(nodes.votacaoRows.innerHTML, 'Canções de Ninar');
    assert.match(linhaTatiana, /<td class="proposal-score">9<\/td>\s*$/);
});

test('blocos Projetos DAC e Cronograma do evento mostram os dados da inscrição', () => {
    const context = {
        DOCUMENTOS_ITEM_813: [],
        obterDadosDestaqueDrawer: () => [],
        obterDadosViabilidadeDrawer: () => [],
        obterDadosRelevanciaDrawer: () => [],
        obterDadosGratuidadeDrawer: () => [],
        obterDadosAcessibilidadeDrawer: () => [],
        renderDocumentosDrawer: () => '',
        escapeHtml: valor => String(valor ?? ''),
        renderValueAsHtml: valor => String(valor ?? '')
    };
    const source = [
        extractFunction('formatarValorDrawer'),
        extractFunction('normalizarCampoDestaqueDrawer'),
        extractFunction('obterDadosProjetosDrawer'),
        extractFunction('formatarEtapaDrawer'),
        extractFunction('renderCronogramaDrawer'),
        extractFunction('renderBlocoDadosCriterio')
    ].join('\n');
    const helpers = vm.runInNewContext(
        `${source}\n({ obterDadosProjetosDrawer, renderBlocoDadosCriterio })`,
        context
    );

    // Inscrição unificada: a resposta vem de segundaEtapaTeste.projetoDac.
    const itemUnificado = {
        primeiraEtapa: {
            inscricaoTeste: true,
            segundaEtapaTeste: { projetoDac: 'Projeto Igrejinha Musical' }
        }
    };
    assert.equal(
        JSON.stringify(helpers.obterDadosProjetosDrawer(itemUnificado)),
        JSON.stringify([['Projeto do DAC', 'Projeto Igrejinha Musical']])
    );

    // Inscrição do Forms: a resposta vem do cabeçalho da pergunta.
    const itemForms = {
        primeiraEtapa: {},
        segundaEtapa: {
            headers: ['Tem interesse em inserir a proposta na programação de um dos projetos do DAC? Se sim, qual?'],
            valores: ['Projeto 12:30']
        }
    };
    assert.equal(
        JSON.stringify(helpers.obterDadosProjetosDrawer(itemForms)),
        JSON.stringify([['Projeto do DAC', 'Projeto 12:30']])
    );

    // Sem resposta (evento pago, pergunta não se aplica).
    assert.equal(
        JSON.stringify(helpers.obterDadosProjetosDrawer({ primeiraEtapa: {} })),
        JSON.stringify([['Projeto do DAC', 'Não se aplica']])
    );

    const htmlProjetos = helpers.renderBlocoDadosCriterio('projetos', itemUnificado);
    assert.match(htmlProjetos, /Projeto do DAC/);
    assert.match(htmlProjetos, /Projeto Igrejinha Musical/);

    // Cronograma: só os dias de evento, sem montagem/ensaio/desmontagem.
    const itemCronograma = {
        primeiraEtapa: {
            etapas: {
                montagem: [{ data: '2026-11-08', horario: '13:00 às 22:00' }],
                evento: [{ data: '2026-11-09', horario: '08:00 às 18:00' }],
                desmontagem: [{ data: '2026-11-10', horario: '08:00 às 12:00' }]
            }
        }
    };
    const htmlCronograma = helpers.renderBlocoDadosCriterio('cronograma', itemCronograma);
    assert.match(htmlCronograma, /Cronograma do evento/);
    assert.match(htmlCronograma, /09\/11\/2026, 08:00 às 18:00 \(Evento\)/);
    assert.doesNotMatch(htmlCronograma, /08\/11\/2026/);
    assert.doesNotMatch(htmlCronograma, /10\/11\/2026/);
    // O bloco mostra só o cronograma, sem o quadro do item 8.1.7.
    assert.doesNotMatch(htmlCronograma, /Item 8\.1\.7/);

    // Sem etapas: só o aviso, também sem o quadro do 8.1.7.
    const htmlSemCronograma = helpers.renderBlocoDadosCriterio('cronograma', { primeiraEtapa: {} });
    assert.match(htmlSemCronograma, /Sem dias de evento agendados via site/);
    assert.doesNotMatch(htmlSemCronograma, /Item 8\.1\.7/);

    // O cronograma fixo saiu da avaliação e a mensagem do 8.1.7 não aparece mais
    // (a contagem dos dias reservados é manual).
    const drawerSource = extractFunction('renderDrawerContent');
    assert.doesNotMatch(drawerSource, /Cronograma agendado/);
    assert.doesNotMatch(drawerSource, /Item 8\.1\.7/);
    assert.doesNotMatch(drawerSource, /renderItem817Box/);
});

test('finalização não exige critério padrão excluído (ex.: 8.1.8) nem ignora notas salvas em cascata', () => {
    const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    const rota = server.slice(server.indexOf("app.post('/api/save-assessment'"));
    // A lista de critérios exigidos na finalização exclui os removidos,
    // igual ao painel (obterChavesRubricaNiveis), senão o salvamento geral
    // pede um critério que nunca aparece para o avaliador.
    assert.match(rota, /normalizarCriteriosRemovidos\(await redis\.get\(RUBRICA_REMOVIDOS_KEY\)\)/);
    assert.match(rota, /\.filter\(chave => !criteriosRemovidos\.includes\(chave\)\)/);
    // A completude é conferida no conjunto mesclado (cascata + requisição).
    assert.match(rota, /const valor = scoresAtualizados\[chave\];/);
});

test('rotas de sessão/logout com dois segmentos estão no vercel.json', () => {
    const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'vercel.json'), 'utf8'));
    const srcs = vercel.routes.map(rota => rota.src);
    for (const rota of [
        '^/api/auth/viewer/session$',
        '^/api/auth/viewer/logout$',
        '^/api/auth/admin/session$',
        '^/api/auth/admin/logout$'
    ]) {
        assert.ok(srcs.includes(rota), `vercel.json deve rotear ${rota} (sem isso a Vercel responde 404)`);
    }
});

test('chave Administração: rótulo no admin, aba Avaliações restrita e cabeçalho azul sólido', () => {
    const admin = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    assert.match(admin, /<span>Administração<\/span>/);
    assert.doesNotMatch(admin, /<span>Pode excluir inscrições<\/span>/);

    // Aba Avaliações (classificacao) só aparece/abre com a chave ativa,
    // igual à aba Critérios.
    assert.match(html, /id="tabBtnClassificacao"[^>]*hidden>/);
    assert.match(html, /tabBtnClassificacao\.hidden = viewerCanDeleteInscricoes !== true/);
    const alternar = extractFunction('alternarAbaAvaliador');
    assert.match(alternar, /\['classificacao', 'criterios'\]\.includes\(aba\) && temAdministracao/);
    assert.match(alternar, /chave === 'criterios' \|\| chave === 'classificacao'\) botao\.hidden = !temAdministracao/);

    // Cabeçalho das tabelas (Votação e Avaliações concluídas) em azul
    // sólido #2563eb, o mesmo do botão Pré-visualizar e gerar PDF.
    assert.match(html, /\.ranking-table th\{[^}]*background:#2563eb;/);
    assert.doesNotMatch(html, /\.ranking-table th\{[^}]*linear-gradient/);
    assert.match(html, /\.btn-refresh\{background:#2563eb;color:#fff\}/);
});

test('refresh do admin não cai no modo avaliador por causa do painel do avaliador', async () => {
    const admin = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const inicio = admin.indexOf('(async function checkSavedSession() {');
    assert.notEqual(inicio, -1);
    const fim = admin.indexOf('})();', inicio) + '})();'.length;
    const fonte = admin.slice(inicio, fim);

    async function restaurar(respostas) {
        const storage = new Map([['dac_role', 'viewer'], ['dac_viewer_email', 'cristiano@exemplo']]);
        const contexto = {
            userRole: null,
            viewerEmail: null,
            localStorage: {
                getItem: chave => storage.get(chave) ?? null,
                setItem: (chave, valor) => storage.set(chave, String(valor)),
                removeItem: chave => storage.delete(chave)
            },
            fetch: async (url) => {
                const fila = respostas[url];
                const resposta = fila.length > 1 ? fila.shift() : fila[0];
                return {
                    status: resposta.status,
                    ok: resposta.status >= 200 && resposta.status < 300,
                    json: async () => resposta.data || {}
                };
            },
            setTimeout: (fn) => { fn(); return 0; },
            initApp: () => { contexto.iniciou = true; }
        };
        await vm.runInNewContext(fonte, contexto);
        return contexto;
    }

    const sessaoAdmin = { status: 200, data: { success: true } };
    const sessaoViewer = { status: 200, data: { success: true, email: 'cristiano@exemplo' } };
    const semSessao = { status: 401, data: {} };

    // Logado nos dois painéis (dac_role legado = viewer): admin vence.
    let ctx = await restaurar({
        '/api/auth/admin/session': [sessaoAdmin],
        '/api/auth/viewer/session': [sessaoViewer]
    });
    assert.equal(ctx.userRole, 'admin');
    assert.equal(ctx.iniciou, true);

    // Falha transitória na sessão admin: tenta de novo, não cai p/ viewer.
    ctx = await restaurar({
        '/api/auth/admin/session': [{ status: 500, data: {} }, sessaoAdmin],
        '/api/auth/viewer/session': [sessaoViewer]
    });
    assert.equal(ctx.userRole, 'admin');

    // Sem sessão admin, com sessão de avaliador: modo viewer (só Inscrições).
    ctx = await restaurar({
        '/api/auth/admin/session': [semSessao],
        '/api/auth/viewer/session': [sessaoViewer]
    });
    assert.equal(ctx.userRole, 'viewer');

    // Sem nenhuma sessão: fica na tela de login.
    ctx = await restaurar({
        '/api/auth/admin/session': [semSessao],
        '/api/auth/viewer/session': [semSessao]
    });
    assert.equal(ctx.userRole, null);
    assert.equal(ctx.iniciou, undefined);

    // Painéis não compartilham mais a chave de papel.
    assert.doesNotMatch(admin, /localStorage\.setItem\('dac_role'/);
    assert.doesNotMatch(html, /localStorage\.setItem\('dac_role'/);
    assert.match(admin, /localStorage\.setItem\('dac_admin_role', 'admin'\)/);
    assert.match(html, /localStorage\.setItem\('dac_viewer_role', 'viewer'\)/);
});
