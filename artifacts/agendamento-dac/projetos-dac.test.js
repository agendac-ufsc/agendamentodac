const test = require('node:test');
const assert = require('node:assert/strict');
const { PROJETOS_DAC_PADRAO, normalizarProjetosDac } = require('./projetos-dac');

test('projetos padrão são os três atuais, ativos e com link', () => {
    assert.deepEqual(
        PROJETOS_DAC_PADRAO.map(p => p.nome),
        ['Em Cena - Carmen Fossari', 'Projeto 12:30', 'Projeto Igrejinha Musical']
    );
    assert.ok(PROJETOS_DAC_PADRAO.every(p => p.ativo && p.link.startsWith('https://')));
});

test('normalizarProjetosDac mantém nome, link opcional e ativo/desativado', () => {
    assert.deepEqual(normalizarProjetosDac([
        { nome: 'Projeto Igrejinha Musical', link: 'https://dac.ufsc.br/projeto-igrejinha-musical/', ativo: true },
        { nome: 'Projeto Novo', link: '', ativo: true },
        { nome: 'Projeto Descontinuado', ativo: false }
    ]), [
        { nome: 'Projeto Igrejinha Musical', link: 'https://dac.ufsc.br/projeto-igrejinha-musical/', ativo: true },
        { nome: 'Projeto Novo', link: '', ativo: true },
        { nome: 'Projeto Descontinuado', link: '', ativo: false }
    ]);
});

test('normalizarProjetosDac descarta sem nome, repetido e link inválido', () => {
    assert.deepEqual(normalizarProjetosDac([
        { nome: '  ', link: 'https://exemplo.com', ativo: true },
        { nome: 'Projeto 12:30', link: 'javascript:alert(1)', ativo: true },
        { nome: 'projeto 12:30', link: 'https://dac.ufsc.br/projeto-1230/', ativo: true },
        'lixo',
        null
    ]), [
        { nome: 'Projeto 12:30', link: '', ativo: true }
    ]);
    assert.equal(normalizarProjetosDac('não é lista'), null);
    assert.deepEqual(normalizarProjetosDac([]), []);
});
