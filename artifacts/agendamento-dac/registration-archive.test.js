const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
    avaliarElegibilidadeArquivo,
    etapasEsperadasArquivo,
    criarRegistroArquivado,
    criarResumoBloqueioArquivo,
    filtrarRegistrosArquivadosExcluidos,
    obterBlobUrlUploadInscricao,
    filtrarUploadsBlobExcluidos,
    extrairNomeEventoCalendario,
    normalizarTextoCalendario,
    correspondeEventoEtapa,
    isTrustedLegacyCalendarEvent
} = require('./registration-archive');
const archiveFixtures = require('./registration-archive.fixtures');

function extractFunction(source, name) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `função ${name} não encontrada`);
    const openBrace = source.indexOf('{', start);
    assert.notEqual(openBrace, -1, `corpo de ${name} não encontrado`);
    let depth = 0;
    for (let index = openBrace; index < source.length; index++) {
        if (source[index] === '{') depth++;
        if (source[index] === '}') depth--;
        if (depth === 0) return source.slice(start, index + 1);
    }
    assert.fail(`corpo de ${name} não foi fechado`);
}

function extractStageColorFunction(source) {
    const palette = source.match(/const CORES_ETAPAS_PROCESSO = Object\.freeze\(\{[\s\S]*?\}\);/);
    assert.ok(palette, 'paleta de cores das etapas não encontrada');
    const context = vm.createContext({});
    vm.runInContext(
        `${palette[0]}\n${extractFunction(source, 'corEtapaProcesso')}\nthis.corEtapaProcesso = corEtapaProcesso;`,
        context
    );
    return context.corEtapaProcesso;
}

test('usa vermelho para não enviado, âmbar aguardando e verde concluído', () => {
    const html = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const corEtapaProcesso = extractStageColorFunction(html);

    assert.equal(corEtapaProcesso(false, false), '#dc2626');
    assert.equal(corEtapaProcesso(true, false), '#d97706');
    assert.equal(corEtapaProcesso(true, true), '#16a34a');
});

test('ordena o arquivo pela data do último Evento, mais recente primeiro', () => {
    const html = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const source = extractFunction(html, 'ordenarRegistrosArquivo');
    const ordenar = vm.runInNewContext(`(${source})`, {
        findArchiveSourceRecord: item => item?.sourceRecord || null,
        obterDatasEventoVisual: item => ({ dates: item?.sourceEventDates || [] }),
        normalizarDataEventoVisual: value => {
            const match = String(value || '').match(/(\d{4})-(\d{2})-(\d{2})/);
            return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
        }
    });
    const registros = [
        { id: 'abril', lastEventEnd: '2026-04-15T22:00:00.000Z' },
        { id: 'outubro-visual', visualOnly: true, eventDates: ['2026-10-19'] },
        { id: 'novembro-visual', visualOnly: true, eventDates: ['2026-11-09'] },
        { id: 'multiplas-datas', visualOnly: true, eventDates: ['2026-04-01', '2026-11-02'] },
        { id: 'outubro-fonte', sourceRecord: { sourceEventDates: ['2026-10-21'] } }
    ];

    const ordenados = ordenar(registros);
    assert.deepEqual(Array.from(ordenados, item => item.id), [
        'novembro-visual',
        'multiplas-datas',
        'outubro-fonte',
        'outubro-visual',
        'abril'
    ]);
    assert.deepEqual(registros.map(item => item.id), [
        'abril', 'outubro-visual', 'novembro-visual', 'multiplas-datas', 'outubro-fonte'
    ]);
});

const agora = new Date('2026-10-09T12:00:00.000Z');
const fimEvento = new Date(agora.getTime() - 1000).toISOString();

function inscricao(overrides = {}) {
    return {
        id: 'site_123',
        nome: 'Pessoa Proponente',
        email: 'pessoa@example.org',
        telefone: '48999990000',
        evento: 'Mostra de Música',
        legacyId: 'forms_pessoa_mostra_1',
        localNome: 'Teatro Carmen Fossari',
        calendarId: 'cal-teatro',
        timestamp: '2026-01-01T10:00:00.000Z',
        calendarSynced: true,
        etapas: {
            evento: { data: '2026-08-01', horario: '19:00-21:00' },
            montagem: { data: '2026-07-31', horario: '10:00-12:00' }
        },
        ...overrides
    };
}

function evento(overrides = {}) {
    return {
        id: 'calendar-event-1',
        summary: 'Evento: Mostra de Música',
        status: 'confirmed',
        start: { dateTime: '2026-08-01T19:00:00-03:00' },
        end: { dateTime: fimEvento },
        extendedProperties: {
            private: {
                dac_source: 'sistema',
                dac_inscricao_id: 'site_123'
            }
        },
        ...overrides
    };
}

test('vincula evento novo por ID e aceita evento legado somente com nome, data e horário exatos', () => {
    const prova = avaliarElegibilidadeArquivo(inscricao(), [evento()], agora);
    assert.equal(prova.elegivel, true);

    const idDeOutraInscricao = avaliarElegibilidadeArquivo(inscricao(), [
        evento({ extendedProperties: { private: { dac_source: 'sistema', dac_inscricao_id: 'outra' } } })
    ], agora);
    assert.equal(idDeOutraInscricao.elegivel, false);

    const eventoLegado = evento({
        extendedProperties: { private: { dac_source: 'sistema' } }
    });
    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [eventoLegado], agora).elegivel, true);
    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [eventoLegado], agora, {
        legacyEventIds: new Set()
    }).elegivel, false);

    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [
        evento({
            extendedProperties: { private: { dac_source: 'sistema' } },
            start: { dateTime: '2026-08-02T19:00:00-03:00' }
        })
    ], agora).elegivel, false);
    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [
        evento({
            extendedProperties: { private: { dac_source: 'sistema' } },
            start: { dateTime: '2026-08-01T18:00:00-03:00' }
        })
    ], agora).elegivel, false);
    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [
        evento({ extendedProperties: { private: {} } })
    ], agora).elegivel, false);

    const eventoAntigoSemMarcador = evento({
        extendedProperties: { private: {} },
        description: '<strong>EM ANÁLISE</strong>'
    });
    assert.equal(
        avaliarElegibilidadeArquivo(inscricao(), [eventoAntigoSemMarcador], agora, {
            legacyEventIds: new Set([eventoAntigoSemMarcador.id])
        }).elegivel,
        true
    );
    assert.equal(
        avaliarElegibilidadeArquivo(inscricao(), [eventoAntigoSemMarcador], agora, {
            legacyEventIds: new Set()
        }).elegivel,
        false
    );
});

test('valida o resumo original dos eventos de inscrições antigas do Forms', () => {
    const inscricaoForms = inscricao({
        id: 'forms_pessoa_mostra_1',
        etapas: {
            evento: [{
                data: '2026-08-01',
                horario: '19:00 às 21:00',
                _archiveEventSummary: 'Evento 1: Mostra de Música'
            }]
        }
    });
    const eventoForms = evento({
        summary: 'Evento 1: Mostra de Música',
        extendedProperties: { private: { dac_source: 'sistema' } }
    });
    assert.equal(avaliarElegibilidadeArquivo(inscricaoForms, [eventoForms], agora).elegivel, true);
});

test('reconhece títulos antigos do calendário com hífen e diferentes etapas', () => {
    const tituloFormulario = 'NECRÓPSIA - ESTUDOS PARA RESSUSCITAR UM CADÁVER';
    const tituloCalendario = 'Necrópsia – estudos para ressuscitar um cadáver';

    assert.equal(
        normalizarTextoCalendario(tituloFormulario),
        normalizarTextoCalendario(tituloCalendario)
    );
    assert.equal(
        extrairNomeEventoCalendario(`Montagem - ${tituloCalendario}`),
        tituloCalendario
    );
    assert.equal(
        extrairNomeEventoCalendario(`Evento - ${tituloCalendario}`),
        tituloCalendario
    );
    assert.equal(
        extrairNomeEventoCalendario(`Evento 2: ${tituloCalendario}`),
        tituloCalendario
    );
    assert.equal(extrairNomeEventoCalendario(tituloCalendario), '');
});

test('corresponde a resumo legado quando o tipo de hífen varia', () => {
    const titulo = 'Necrópsia - estudos para ressuscitar um cadáver';
    const inscricaoLegada = inscricao({
        evento: titulo,
        etapas: {
            evento: [{
                data: '2026-08-01',
                horario: '19:00 às 21:00',
                _archiveEventSummary: `Evento - ${titulo.replace(' - ', ' – ')}`
            }]
        }
    });
    const esperado = etapasEsperadasArquivo(inscricaoLegada)[0];
    const calendarEvent = evento({
        summary: `Evento - ${titulo}`,
        start: { dateTime: '2026-08-01T19:00:00-03:00' }
    });

    assert.equal(correspondeEventoEtapa(calendarEvent, esperado), true);
});

test('confirma origem de eventos antigos sem marcador por metadados ou descrição oficial', () => {
    assert.equal(isTrustedLegacyCalendarEvent(evento({
        extendedProperties: { private: {} },
        description: '<strong>EM ANÁLISE</strong>'
    })), true);
    assert.equal(isTrustedLegacyCalendarEvent(evento({
        extendedProperties: { private: {} },
        description: 'Em análise\nLocal: Teatro Carmen Fossari'
    })), true);
    assert.equal(isTrustedLegacyCalendarEvent(evento({
        extendedProperties: { private: {} },
        creator: { email: 'calendar-bot@example.org' }
    }), 'calendar-bot@example.org'), true);
    assert.equal(isTrustedLegacyCalendarEvent(evento({
        extendedProperties: { private: { dac_source: 'manual' } },
        description: '<strong>EM ANÁLISE</strong>'
    })), false);
    assert.equal(isTrustedLegacyCalendarEvent(evento({
        extendedProperties: { private: { dac_inscricao_id: 'another-registration' } },
        description: '<strong>EM ANÁLISE</strong>'
    })), false);
});

test('mantém inscrição ativa até o fim da última ocorrência e agenda a verificação', () => {
    const fimFuturo = '2026-10-10T00:00:00.000Z';
    const inscricaoComDoisEventos = inscricao({ etapas: { evento: [
        { data: '2026-08-01', horario: '19:00 às 21:00' },
        { data: '2026-10-09', horario: '19:00 às 21:00' }
    ] } });
    const prova = avaliarElegibilidadeArquivo(inscricaoComDoisEventos, [
        evento({ summary: 'Evento 1: Mostra de Música' }),
        evento({
            id: 'calendar-event-2',
            summary: 'Evento 2: Mostra de Música',
            start: { dateTime: '2026-10-09T19:00:00-03:00' },
            end: { dateTime: fimFuturo },
            extendedProperties: { private: { dac_source: 'sistema', dac_inscricao_id: 'site_123' } }
        })
    ], agora);
    assert.equal(prova.elegivel, false);
    assert.equal(prova.nextCheckAt, fimFuturo);
});

test('não arquiva sincronização incompleta, cancelamentos ou eventos sem fim', () => {
    assert.equal(avaliarElegibilidadeArquivo(inscricao({ calendarSynced: false }), [evento()], agora).elegivel, false);
    assert.equal(avaliarElegibilidadeArquivo(inscricao({ statusInscricao: 'Cancelado' }), [evento()], agora).elegivel, false);
    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [evento({ end: {} })], agora).elegivel, false);
});

test('arquiva registro histórico com data brasileira, título legado e fuso equivalente', () => {
    const prova = avaliarElegibilidadeArquivo(
        archiveFixtures.historicalRegistration,
        [archiveFixtures.historicalEvent],
        archiveFixtures.referenceDate
    );
    assert.equal(prova.elegivel, true);
    assert.equal(prova.ultimoEventoEm, '2026-04-16T00:00:00.000Z');
});

test('exige correspondência inequívoca de todas as ocorrências históricas', () => {
    const prova = avaliarElegibilidadeArquivo(
        archiveFixtures.multipleOccurrenceRegistration,
        archiveFixtures.multipleOccurrenceEvents,
        archiveFixtures.referenceDate
    );
    assert.equal(prova.elegivel, true);
    assert.equal(prova.eventos.length, 2);
    assert.equal(prova.ultimoEventoEm, '2026-08-15T00:30:00.000Z');
});

test('mantém ativa uma ocorrência futura em registro com várias etapas', () => {
    const prova = avaliarElegibilidadeArquivo(
        archiveFixtures.futureRegistration,
        [archiveFixtures.futureEvent],
        archiveFixtures.referenceDate
    );
    assert.equal(prova.elegivel, false);
    assert.match(prova.motivo, /futura/i);
});

test('mantém ativo quando falta data final no calendário', () => {
    const prova = avaliarElegibilidadeArquivo(
        archiveFixtures.historicalRegistration,
        [{ ...archiveFixtures.historicalEvent, end: {} }],
        archiveFixtures.referenceDate
    );
    assert.equal(prova.elegivel, false);
    assert.match(prova.motivo, /data final/i);
});

test('mantém ativo quando não há correspondência no calendário', () => {
    const prova = avaliarElegibilidadeArquivo(
        archiveFixtures.historicalRegistration,
        [],
        archiveFixtures.referenceDate
    );
    assert.equal(prova.elegivel, false);
    assert.match(prova.motivo, /não foi localizada/i);
});

test('mantém ativo quando duas ocorrências são igualmente compatíveis', () => {
    const duplicado = {
        ...archiveFixtures.historicalEvent,
        id: 'fixture-calendar-event-duplicate'
    };
    const prova = avaliarElegibilidadeArquivo(
        archiveFixtures.historicalRegistration,
        [archiveFixtures.historicalEvent, duplicado],
        archiveFixtures.referenceDate
    );
    assert.equal(prova.elegivel, false);
    assert.match(prova.motivo, /ambígua/i);
});

for (const status of ['cancelled', 'canceled']) {
    test(`mantém ativa uma ocorrência com status ${status} no calendário`, () => {
        const prova = avaliarElegibilidadeArquivo(
            archiveFixtures.historicalRegistration,
            [{ ...archiveFixtures.historicalEvent, status }],
            archiveFixtures.referenceDate
        );
        assert.equal(prova.elegivel, false);
        assert.match(prova.motivo, /cancelada/i);
    });
}

test('resumo administrativo do bloqueio não inclui dados do proponente ou IDs', () => {
    const resumo = criarResumoBloqueioArquivo({
        ...archiveFixtures.historicalRegistration,
        nome: 'Nome sintético privado',
        email: 'nao-usar@example.invalid',
        telefone: '0000000000'
    }, 'Correspondência ausente.');
    assert.deepEqual(resumo, {
        eventName: 'Mostra Cênica de Exemplo',
        venue: 'Local de teste',
        eventDates: ['2026-04-15'],
        reason: 'Correspondência ausente.'
    });
});

test('arquiva no horário final e entende evento de dia inteiro', () => {
    const inscricaoNoFim = inscricao({
        etapas: { evento: { data: '2026-10-09', horario: '08:00 às 09:00' } }
    });
    assert.equal(avaliarElegibilidadeArquivo(inscricaoNoFim, [evento({
        start: { dateTime: '2026-10-09T08:00:00-03:00' },
        end: { dateTime: agora.toISOString() }
    })], agora).elegivel, true);
    assert.equal(avaliarElegibilidadeArquivo(inscricaoNoFim, [evento({
        start: { dateTime: '2026-10-09T08:00:00-03:00' },
        end: { dateTime: new Date(agora.getTime() - 1000).toISOString() }
    })], agora).elegivel, true);
    assert.equal(avaliarElegibilidadeArquivo(inscricao(), [evento({ end: { date: '2026-10-08' } })], agora).elegivel, true);
});

test('resumo arquivado preserva o original e não copia documentos ou dados extensos', () => {
    const source = inscricao({
        documentos: [{ blobUrl: 'https://example.org/private', tamanho: 1000 }],
        segundaEtapaTeste: { cpf: '00000000000' },
        termoDados: { cpfCnpj: '00000000000', endereco: 'Rua privada' },
        termoAssinado: true,
        termoAssinadoEm: '2026-08-05T12:00:00.000Z',
        termoPdf: {
            pathname: 'termos/assinados/document.pdf',
            blobUrl: 'https://blob.example/document.pdf',
            fileName: 'termo.pdf',
            storedAt: '2026-08-05T12:00:00.000Z'
        }
    });
    const original = JSON.parse(JSON.stringify(source));
    const prova = avaliarElegibilidadeArquivo(source, [evento()], agora);
    const archived = criarRegistroArquivado(source, prova, agora);

    assert.deepEqual(source, original);
    assert.equal(archived.eventName, source.evento);
    assert.equal(archived.applicantEmail, source.email);
    assert.equal(archived.legacyId, source.legacyId);
    assert.equal(archived.termoPdf.fileName, 'termo.pdf');
    assert.equal('documentos' in archived, false);
    assert.equal('segundaEtapaTeste' in archived, false);
    assert.equal('termoDados' in archived, false);
});

test('arquivamento manual registra inscrição sem datas sem prova do calendário', () => {
    const source = inscricao({
        id: 'forms_teste_mostra_3',
        legacyId: 'forms_teste_mostra',
        etapas: {},
        calendarSynced: false,
        timestamp: '2026-03-02T09:00:00.000Z'
    });
    const archived = criarRegistroArquivado(source, { ultimoEventoEm: null, eventos: [] }, agora);

    assert.equal(archived.id, 'forms_teste_mostra_3');
    assert.equal(archived.legacyId, 'forms_teste_mostra');
    assert.equal(archived.eventName, source.evento);
    assert.equal(archived.applicantEmail, source.email);
    assert.equal(archived.lastEventEnd, null);
    assert.deepEqual(archived.calendarEvents, []);
    assert.equal('documentos' in archived, false);
});

test('ordena registro manual sem data após os registros com data', () => {
    const html = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const source = extractFunction(html, 'ordenarRegistrosArquivo');
    const ordenar = vm.runInNewContext(`(${source})`, {
        findArchiveSourceRecord: item => item?.sourceRecord || null,
        obterDatasEventoVisual: item => ({ dates: item?.sourceEventDates || [] }),
        normalizarDataEventoVisual: value => {
            const match = String(value || '').match(/(\d{4})-(\d{2})-(\d{2})/);
            return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
        }
    });
    const registros = [
        { id: 'manual-sem-data', lastEventEnd: null, calendarEvents: [] },
        { id: 'novembro', lastEventEnd: '2026-11-09T22:00:00.000Z' },
        { id: 'abril', lastEventEnd: '2026-04-15T22:00:00.000Z' }
    ];

    const ordenados = ordenar(registros);
    assert.deepEqual(Array.from(ordenados, item => item.id), ['novembro', 'abril', 'manual-sem-data']);
});

test('remove registros arquivados pelos IDs atuais ou legados', () => {
    const registros = [
        { id: 'site_1', legacyId: 'forms_1' },
        { id: 'site_2', legacyId: 'forms_2' },
        { id: 'site_3', legacyId: '' }
    ];
    assert.deepEqual(
        filtrarRegistrosArquivadosExcluidos(registros, [
            { id: 'site_1', legacyId: 'forms_1' },
            { id: 'outro_id', legacyId: 'forms_2' },
            { id: '' }
        ]),
        [{ id: 'site_3', legacyId: '' }]
    );
});

test('limita a limpeza aos uploads Blob da inscrição e preserva outros arquivos', () => {
    const url = 'https://store.private.blob.vercel-storage.com/inscricoes/site_123/arquivo.pdf';
    assert.equal(obterBlobUrlUploadInscricao({
        pathname: 'inscricoes/site_123/arquivo.pdf',
        blobUrl: url
    }, 'site_123'), url);
    assert.equal(obterBlobUrlUploadInscricao({
        pathname: 'inscricoes/site_999/arquivo.pdf',
        blobUrl: url
    }, 'site_123'), null);
    assert.equal(obterBlobUrlUploadInscricao({
        pathname: 'inscricoes/site_123/outro.pdf',
        blobUrl: url
    }, 'site_123'), null);
    assert.equal(obterBlobUrlUploadInscricao({
        pathname: 'termos/assinados/termo.pdf',
        blobUrl: 'https://store.private.blob.vercel-storage.com/termos/assinados/termo.pdf'
    }, 'site_123'), null);
    assert.equal(obterBlobUrlUploadInscricao({
        pathname: 'inscricoes/site_123/arquivo.pdf',
        url: 'https://drive.google.com/file/d/documento'
    }, 'site_123'), null);
});

test('remove só os blobs confirmados e preserva termo assinado e links externos', () => {
    const remover = 'https://store.private.blob.vercel-storage.com/inscricoes/site_123/arquivo.pdf';
    const manter = {
        id: 'other',
        pathname: 'inscricoes/site_123/outro.pdf',
        blobUrl: 'https://store.private.blob.vercel-storage.com/inscricoes/site_123/outro.pdf'
    };
    const termo = {
        pathname: 'termos/assinados/termo.pdf',
        blobUrl: 'https://store.private.blob.vercel-storage.com/termos/assinados/termo.pdf'
    };
    const externo = { url: 'https://drive.google.com/file/d/documento' };
    assert.deepEqual(
        filtrarUploadsBlobExcluidos([
            { pathname: 'inscricoes/site_123/arquivo.pdf', blobUrl: remover },
            manter,
            termo,
            externo
        ], 'site_123', new Set([remover])),
        [manter, termo, externo]
    );
});

test('mantém a ação do termo disponível nas inscrições arquivadas', () => {
    const html = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const obterAcaoSource = extractFunction(html, 'obterAcaoTermoArquivo');
    const corEtapaProcesso = extractStageColorFunction(html);
    const obterAcao = vm.runInNewContext(`(${obterAcaoSource})`, { corEtapaProcesso });

    const incompleto = obterAcao({
        primeiraEtapa: { id: 'site_123', termoAssinado: false }
    });
    assert.equal(incompleto.enabled, true);
    assert.equal(incompleto.color, '#dc2626');
    assert.match(incompleto.title, /não enviado|histórico/i);

    const aguardando = obterAcao({
        primeiraEtapa: { id: 'site_124', termoAssinado: false, termoLinkEnviadoEm: '2026-10-09T12:00:00.000Z' }
    });
    assert.equal(aguardando.color, '#d97706');
    assert.match(aguardando.title, /aguardando/i);

    const completo = obterAcao({
        primeiraEtapa: { id: 'site_456', termoAssinado: 'true' }
    });
    assert.equal(completo.enabled, true);
    assert.equal(completo.color, '#16a34a');
    assert.match(completo.title, /concluído/i);

    const semOrigem = obterAcao(null);
    assert.equal(semOrigem.enabled, false);
    assert.match(semOrigem.title, /indisponíveis/i);

    assert.match(html, /abrirEditorTermoArquivo\(\$\{archiveIndex\}\)/);
    assert.match(html, /termPdfAvailable === true/);
});

test('abre o editor de termo pelo registro completo do Arquivo', () => {
    const html = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    const corEtapaProcesso = extractStageColorFunction(html);
    const archiveItem = { id: 'site_123', legacyId: 'forms_123' };
    const sourceRecord = {
        primeiraEtapa: { id: 'site_123', legacyId: 'forms_123', termoAssinado: false }
    };
    const opened = [];
    const openedHandler = vm.runInNewContext(
        `(${extractFunction(html, 'abrirEditorTermoArquivo')})`,
        {
            userRole: 'admin',
            archiveDisplayRecords: [archiveItem],
            findArchiveSourceRecord: () => sourceRecord,
            obterAcaoTermoArquivo: vm.runInNewContext(`(${extractFunction(html, 'obterAcaoTermoArquivo')})`, { corEtapaProcesso }),
            allUnificados: [],
            abrirEditorTermoRegistro: (...args) => opened.push(args),
            alert: message => { throw new Error(message); }
        }
    );

    openedHandler(0);
    assert.equal(opened.length, 1);
    assert.equal(opened[0][0], sourceRecord);
    assert.equal(opened[0][1], null);
    assert.equal(opened[0][2], true);
});
