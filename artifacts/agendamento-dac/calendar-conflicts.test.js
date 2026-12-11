const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
    parseTimeRange,
    schedulesConflict,
    scheduleConflictsWithCalendarEvents,
    usesMinimumRestInterval,
    MINIMUM_REST_INTERVAL_MINUTES,
    shouldBlockScheduleConflict,
    horariosHomologados,
    classifyCalendarEventSource,
    createOfficializedCalendarBlocks
} = require('./schedule-time-conflicts');
const { validateScheduleRules } = require('./schedule-rules');

test('cada proposta aceita no máximo dois ensaios', () => {
    const etapas = { evento: { data: '2026-11-19', horario: '14:00 às 16:00' }, ensaio: [
        { data: '2026-11-16', horario: '09:00 às 10:00' },
        { data: '2026-11-17', horario: '09:00 às 10:00' }
    ] };
    assert.equal(validateScheduleRules(etapas, true), null);
    assert.equal(validateScheduleRules({ ...etapas, ensaio: [...etapas.ensaio, { data: '2026-11-18', horario: '09:00 às 10:00' }] }, true), 'Cada proposta pode incluir no máximo 2 ensaios.');
});

test('ensaios de segunda a sexta independem da restrição de eventos a partir de quinta', () => {
    const etapas = { evento: { data: '2026-11-19', horario: '14:00 às 16:00' }, ensaio: [
        { data: '2026-11-16', horario: '09:00 às 10:00' },
        { data: '2026-11-18', horario: '09:00 às 10:00' }
    ] };
    assert.equal(validateScheduleRules(etapas, true), null);
});

test('sábado só é liberado pelo Evento da própria proposta; evento de outro proponente não conta', () => {
    const eventoNoSabadoDaProposta = { evento: { data: '2026-11-21' }, ensaio: { data: '2026-11-21', horario: '09:00 às 10:00' } };
    // A validação recebe apenas as etapas da proposta atual.
    const propostaSemEventoNoSabado = { evento: { data: '2026-11-19' }, ensaio: { data: '2026-11-21', horario: '09:00 às 10:00' } };
    const domingoMesmoEvento = { evento: { data: '2026-11-22' }, ensaio: { data: '2026-11-22', horario: '09:00 às 10:00' } };
    assert.equal(validateScheduleRules(eventoNoSabadoDaProposta, true), null);
    assert.match(validateScheduleRules(propostaSemEventoNoSabado, true), /sábado/);
    assert.match(validateScheduleRules(domingoMesmoEvento, true), /segunda a sexta/);
});

test('a restrição quinta a domingo continua valendo para eventos', () => {
    const etapas = { evento: { data: '2026-11-18', horario: '14:00 às 16:00' }, ensaio: { data: '2026-11-16', horario: '09:00 às 10:00' } };
    assert.equal(validateScheduleRules(etapas, true), 'Inscrições só são aceitas para datas de quinta-feira a domingo.');
    assert.equal(validateScheduleRules(etapas, false), null);
});

test('manhãs de sábado e domingo ficam bloqueadas quando a regra está ativa', () => {
    // 2026-11-21 é sábado e 2026-11-22 é domingo; 2026-11-20 é sexta-feira.
    const sabadoManha = { evento: { data: '2026-11-21', horario: '09:00 às 10:00' } };
    assert.match(validateScheduleRules(sabadoManha, false, [], [], true), /manhã/);
    assert.match(validateScheduleRules({ evento: { data: '2026-11-21', horario: '12:30 às 13:30' } }, false, [], [], true), /manhã/);
    assert.match(validateScheduleRules({ evento: { data: '2026-11-22', horario: '09:00 às 10:00' } }, false, [], [], true), /manhã/);
    assert.equal(validateScheduleRules({ evento: { data: '2026-11-21', horario: '13:00 às 14:00' } }, false, [], [], true), null);
    assert.equal(validateScheduleRules({ evento: { data: '2026-11-20', horario: '09:00 às 10:00' } }, false, [], [], true), null);
    assert.equal(validateScheduleRules(sabadoManha, false, [], [], false), null);
});

test('parseTimeRange aceita os formatos atuais e legado', () => {
    assert.deepEqual(parseTimeRange('18:00 às 19:30'), { start: 1080, end: 1170 });
    assert.deepEqual(parseTimeRange('18:00 - 19:30'), { start: 1080, end: 1170 });
    assert.equal(parseTimeRange('25:00 às 26:00'), null);
    assert.equal(parseTimeRange('19:00 às 18:00'), null);
});

test('schedulesConflict mantém o conflito entre locais como padrão', () => {
    const solicitada = { evento: { data: '2026-11-20', horario: '13:30 às 15:00' } };
    const existente = { montagem: { data: '2026-11-20', horario: '14:00 às 16:00' } };

    assert.equal(schedulesConflict(solicitada, existente), true);
});

test('schedulesConflict separa os locais quando a unificação está desativada', () => {
    const solicitada = { evento: { data: '2026-11-20', horario: '13:30 às 15:00' } };
    const existente = { montagem: { data: '2026-11-20', horario: '14:00 às 16:00' } };
    const opcoes = { compareDifferentLocations: false, firstLocation: 'teatro', secondLocation: 'Igrejinha da UFSC' };

    assert.equal(schedulesConflict(solicitada, existente, undefined, opcoes), false);
    assert.equal(schedulesConflict(solicitada, existente, undefined, { ...opcoes, secondLocation: 'Teatro Carmen Fossari' }), true);
    assert.equal(schedulesConflict(solicitada, existente, undefined, { ...opcoes, secondLocation: null }), true);
});

test('schedulesConflict permite outra data e horários além da margem de segurança', () => {
    const solicitada = {
        evento: { data: '2026-11-20', horario: '16:30 às 17:30' }
    };
    const existente = {
        ensaio: [
            { data: '2026-11-20', horario: '14:00 às 16:00' },
            { data: '2026-11-21', horario: '16:30 às 17:30' }
        ]
    };

    assert.equal(schedulesConflict(solicitada, existente), false);
});

test('novas inscrições exigem 60 minutos de intervalo entre horários', () => {
    const eventoAnterior = { evento: { data: '2026-11-20', horario: '12:00 às 13:00' } };
    const trintaMinutosDepois = { evento: { data: '2026-11-20', horario: '13:30 às 14:00' } };
    const umaHoraDepois = { evento: { data: '2026-11-20', horario: '14:00 às 15:00' } };
    const trintaMinutosAntes = { evento: { data: '2026-11-20', horario: '10:30 às 11:30' } };
    const umaHoraAntes = { evento: { data: '2026-11-20', horario: '10:00 às 11:00' } };

    assert.equal(MINIMUM_REST_INTERVAL_MINUTES, 60);
    assert.equal(schedulesConflict(trintaMinutosDepois, eventoAnterior, MINIMUM_REST_INTERVAL_MINUTES), true);
    assert.equal(schedulesConflict(umaHoraDepois, eventoAnterior, MINIMUM_REST_INTERVAL_MINUTES), false);
    assert.equal(schedulesConflict(trintaMinutosAntes, eventoAnterior, MINIMUM_REST_INTERVAL_MINUTES), true);
    assert.equal(schedulesConflict(umaHoraAntes, eventoAnterior, MINIMUM_REST_INTERVAL_MINUTES), false);
});

test('a revalidação de descanso não afeta inscrições criadas antes da regra', () => {
    assert.equal(usesMinimumRestInterval({}), false);
    assert.equal(usesMinimumRestInterval({ intervaloDescansoMinutos: 30 }), false);
    assert.equal(usesMinimumRestInterval({ intervaloDescansoMinutos: 60 }), true);
});

test('descanso não bloqueia horário em disputa, só evento manual/homologado', () => {
    const eventoSistema = {
        start: '2026-11-20T12:00:00-03:00',
        end: '2026-11-20T13:00:00-03:00',
        local: 'teatro',
        source: 'sistema'
    };
    const eventoManual = { ...eventoSistema, source: 'manual' };
    const mesmoHorario = { evento: { data: '2026-11-20', horario: '12:00 às 13:00' } };
    const trintaMinutosDepois = { evento: { data: '2026-11-20', horario: '13:30 às 14:00' } };
    const umaHoraDepois = { evento: { data: '2026-11-20', horario: '14:00 às 15:00' } };

    // Em disputa (sistema, não homologado): mesmo horário pode ser escolhido.
    assert.equal(scheduleConflictsWithCalendarEvents(mesmoHorario, [eventoSistema], 60, { allowCompetition: true }), false);
    assert.equal(scheduleConflictsWithCalendarEvents(trintaMinutosDepois, [eventoSistema], 60, { allowCompetition: true }), false);
    // Sem disputa, evento de sistema volta a exigir o descanso.
    assert.equal(scheduleConflictsWithCalendarEvents(trintaMinutosDepois, [eventoSistema], 60, { allowCompetition: false }), true);
    // Manual/homologado exige 1h mesmo com disputa permitida.
    assert.equal(scheduleConflictsWithCalendarEvents(trintaMinutosDepois, [eventoManual], 60, { allowCompetition: true }), true);
    assert.equal(scheduleConflictsWithCalendarEvents(umaHoraDepois, [eventoManual], 60, { allowCompetition: true }), false);
    assert.equal(scheduleConflictsWithCalendarEvents(trintaMinutosDepois, [eventoManual], 60, {
        compareDifferentLocations: false,
        firstLocation: 'igrejinha',
        allowCompetition: true
    }), false);
});

test('horários oficializados bloqueiam conflitos mesmo com disputa permitida', () => {
    assert.equal(shouldBlockScheduleConflict({ horariosOficializados: true }, true), true);
    assert.equal(shouldBlockScheduleConflict({ horariosOficializados: false }, true), false);
    assert.equal(shouldBlockScheduleConflict({ horariosOficializados: false }, false), true);
});

test('envio do termo homologa os horários; só avaliado continua em disputa', () => {
    // Avaliado mas sem termo: continua disputável.
    assert.equal(horariosHomologados({}), false);
    assert.equal(shouldBlockScheduleConflict({}, true), false);
    // Termo enviado (inclusive registro antigo sem a marca): bloqueia.
    assert.equal(horariosHomologados({ termoLinkEnviadoEm: '2026-12-11T12:00:00.000Z' }), true);
    assert.equal(shouldBlockScheduleConflict({ termoLinkEnviadoEm: '2026-12-11T12:00:00.000Z' }, true), true);
    // Reverter a oficialização no admin libera de novo.
    assert.equal(horariosHomologados({ termoLinkEnviadoEm: '2026-12-11T12:00:00.000Z', horariosOficializados: false }), false);
});

test('evento de inscrição oficializada é tratado como bloqueio manual', () => {
    const event = {
        creator: { email: 'calendar-service@example.test' },
        extendedProperties: {
            private: { dac_source: 'sistema', dac_inscricao_id: 'insc-42' }
        }
    };

    assert.equal(classifyCalendarEventSource(event, new Set(), 'calendar-service@example.test'), 'sistema');
    assert.equal(classifyCalendarEventSource(event, new Set(['insc-42']), 'calendar-service@example.test'), 'manual');
    assert.equal(classifyCalendarEventSource({ summary: 'Evento manual' }, new Set(), 'calendar-service@example.test'), 'manual');
});

test('oficialização cria bloqueios manuais para todas as etapas quando faltam eventos vinculados', () => {
    const blocks = createOfficializedCalendarBlocks({
        local: 'igrejinha',
        evento: 'Mostra Cultural',
        etapas: {
            ensaio: { data: '2026-12-05', horario: '09:00 às 10:30' },
            evento: [
                { data: '2026-12-06', horario: '14:00 às 16:00' },
                { data: '2026-12-07', horario: '15:00 às 17:00' }
            ]
        }
    });

    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks.map(block => block.local), ['igrejinha', 'igrejinha', 'igrejinha']);
    assert.deepEqual(blocks.map(block => block.source), ['manual', 'manual', 'manual']);
    assert.deepEqual(blocks.map(block => block.start), [
        '2026-12-05T09:00:00-03:00',
        '2026-12-06T14:00:00-03:00',
        '2026-12-07T15:00:00-03:00'
    ]);
});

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

for (const file of ['index-teste.html', 'index.html']) {
    test(`${file} classifica conflitos de intervalo do calendário`, () => {
        const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
        const source = extractFunction(html, 'getCalendarConflictStatus');
        const classify = vm.runInNewContext(`(${source})`);

        const eventoSistema = {
            start: '2026-11-20T14:00:00-03:00',
            end: '2026-11-20T16:00:00-03:00',
            source: 'sistema',
            local: 'igrejinha'
        };
        const eventoManual = {
            start: '2026-11-20T14:00:00-03:00',
            end: '2026-11-20T16:00:00-03:00',
            source: 'manual',
            local: 'igrejinha'
        };

        assert.equal(classify([eventoSistema], 13 * 60 + 30, 15 * 60).sistema, true);
        assert.equal(classify([eventoSistema], 16 * 60 + 30, 17 * 60 + 30).sistema, false);
        assert.equal(classify([eventoManual], 13 * 60 + 30, 15 * 60).manual, true);
    });

    test(`${file} separa disponibilidade entre locais quando configurado`, () => {
        const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
        const filterSource = extractFunction(html, 'getCalendarEventsForLocal');
        const filterByLocal = vm.runInNewContext(`(${filterSource})`);
        const classifySource = extractFunction(html, 'getCalendarConflictStatus');
        const classify = vm.runInNewContext(`(${classifySource})`);
        const eventos = [
            { start: '2026-11-20T14:00:00-03:00', end: '2026-11-20T16:00:00-03:00', source: 'sistema', local: 'igrejinha' },
            { start: '2026-11-20T14:00:00-03:00', end: '2026-11-20T16:00:00-03:00', source: 'manual', local: 'Teatro Carmen Fossari' }
        ];

        const teatroSeparado = filterByLocal(eventos, 'teatro', false);
        assert.equal(teatroSeparado.length, 1);
        assert.equal(classify(teatroSeparado, 13 * 60 + 30, 15 * 60).manual, true);
        assert.equal(classify(teatroSeparado, 13 * 60 + 30, 15 * 60).sistema, false);
        assert.equal(classify(filterByLocal(eventos, 'teatro', true), 13 * 60 + 30, 15 * 60).sistema, true);
        assert.equal(filterByLocal(eventos, 'Igrejinha da UFSC', false).length, 1);
    });

    test(`${file} descanso de 1h só bloqueia evento manual/homologado, não horário em disputa`, () => {
        const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
        const restSource = extractFunction(html, 'getCalendarRestConflictStatus');
        const checkRestDisputa = vm.runInNewContext(`(${restSource})`, { permitirDisputa: true });
        const checkRestSemDisputa = vm.runInNewContext(`(${restSource})`, { permitirDisputa: false });
        const eventoSistema = {
            start: '2026-11-20T12:00:00-03:00',
            end: '2026-11-20T13:00:00-03:00',
            source: 'sistema'
        };
        const eventoManual = { ...eventoSistema, source: 'manual' };

        // Em disputa: mesmo horário e vizinhos ficam selecionáveis (amarelo).
        assert.equal(checkRestDisputa([eventoSistema], '2026-11-20', 12 * 60, 13 * 60), false);
        assert.equal(checkRestDisputa([eventoSistema], '2026-11-20', 13 * 60 + 30, 14 * 60), false);
        assert.equal(checkRestDisputa([eventoSistema], '2026-11-20', 11 * 60, 12 * 60), false);
        // Sem disputa: sistema volta a exigir o descanso.
        assert.equal(checkRestSemDisputa([eventoSistema], '2026-11-20', 13 * 60 + 30, 14 * 60), true);
        // Manual/homologado: descanso vale mesmo com disputa.
        assert.equal(checkRestDisputa([eventoManual], '2026-11-20', 13 * 60 + 30, 14 * 60), true);
        assert.equal(checkRestDisputa([eventoManual], '2026-11-20', 14 * 60, 15 * 60), false);
        assert.equal(checkRestDisputa([eventoManual], '2026-11-20', 11 * 60, 12 * 60), true);
        assert.equal(checkRestDisputa([eventoManual], '2026-11-20', 10 * 60, 11 * 60), false);
        assert.equal(checkRestDisputa([{ start: '2026-11-20', end: '2026-11-21' }], '2026-11-20', 14 * 60, 15 * 60), true);
    });
}
