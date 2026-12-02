const express = require('express');
const fs = require('fs');
const net = require('net');
const path = require('path');
const QRCode = require('qrcode');
const core = require('./core');

const DIR = __dirname;
const PORTA = 3000;

process.on('uncaughtException', (erro) => {
  try { core.log('CRASH capturado: ' + (erro && (erro.stack || erro.message)), DIR); } catch (_) {}
});
process.on('unhandledRejection', (erro) => {
  try { core.log('REJEICAO capturada: ' + (erro && (erro.stack || erro.message)), DIR); } catch (_) {}
});

(function verificarInstanciaUnica() {
  const DADOS = path.join(process.env.APPDATA || require('os').homedir(), 'DisparadorPro');
  try { fs.mkdirSync(DADOS, { recursive: true }); } catch (_) {}
  const ARQ_LOCK = path.join(DADOS, 'servidor.lock');

  function pidVivo(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }

  function lockDeInstanciaViva() {
    try {
      const st = fs.statSync(ARQ_LOCK);
      if (Date.now() - st.mtimeMs >= 15000) return false;
      const pid = parseInt(fs.readFileSync(ARQ_LOCK, 'utf-8').trim(), 10);
      return Number.isFinite(pid) && pid !== process.pid && pidVivo(pid);
    } catch (_) {
      return false;
    }
  }

  if (lockDeInstanciaViva()) {
    console.log('Ja existe um servidor do Disparador Pro no ar. Esta instancia sera encerrada.');
    process.exit(0);
  }
  try { fs.writeFileSync(ARQ_LOCK, String(process.pid)); } catch (_) {}
  setInterval(() => {
    try { fs.writeFileSync(ARQ_LOCK, String(process.pid)); } catch (_) {}
  }, 10000).unref();

  const teste = net.connect(PORTA, '127.0.0.1');
  teste.setTimeout(1500);
  teste.on('connect', () => {
    teste.destroy();
    console.log('Ja existe um servidor do Disparador Pro no ar. Esta instancia sera encerrada.');
    process.exit(0);
  });
  teste.on('timeout', () => { teste.destroy(); });
  teste.on('error', () => {});
})();

const app = express();
app.use(express.json());
app.use(express.static(path.join(DIR, 'public')));

let sock = null;
let sockAtual = null;
let reconexaoAgendada = false;
let estado = { conexao: 'desconectado', ultimoErro: null, qrDataUrl: null };
let conectando = false;
let job = null;
let ultimoDiaAgendado = null;

function agendarReconexao() {
  if (reconexaoAgendada) return;
  reconexaoAgendada = true;
  setTimeout(() => {
    reconexaoAgendada = false;
    conectar().catch(() => {});
  }, 10000);
}

function setEstado(parcial) {
  estado = { ...estado, ...parcial };
}

async function conectar() {
  if (estado.conexao === 'conectado' && sockAtual) return sockAtual;
  if (conectando) return null;
  conectando = true;
  setEstado({ conexao: 'conectando', qrDataUrl: null, ultimoErro: null });

  try {
    if (sock) {
      try { sock.end(new Error('substituido')); } catch (_) {}
    }
    sock = await core.criarSocket(DIR);

    sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
      if (qr) {
        try {
          const dataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
          setEstado({ qrDataUrl: dataUrl, conexao: 'qr' });
        } catch (_) {}
      }
      if (connection === 'open') {
        sockAtual = sock;
        setEstado({ conexao: 'conectado', qrDataUrl: null });
        conectando = false;
        core.log('WhatsApp conectado!', DIR);
      }
      if (connection === 'close') {
        if (sockAtual === sock) sockAtual = null;
        conectando = false;
        const codigo = lastDisconnect?.error?.output?.statusCode;
        if (codigo === core.DisconnectReason.loggedOut) {
          setEstado({ conexao: 'desconectado', ultimoErro: 'Sessao deslogada. Apague a pasta "sessao-baileys" e reinicie.' });
          core.log('Sessao deslogada do WhatsApp.', DIR);
        } else {
          setEstado({ conexao: 'desconectado', ultimoErro: 'Conexao caiu (codigo ' + codigo + '). Reconectando em 10s...' });
          core.log('Conexao caiu (codigo ' + codigo + '). Reconectando...', DIR);
          agendarReconexao();
        }
      }
    });

    setTimeout(() => {
      if (estado.conexao !== 'conectado' && estado.conexao !== 'qr' && conectando) {
        conectando = false;
        setEstado({ conexao: 'desconectado', ultimoErro: 'Tempo esgotado ao conectar.' });
      }
    }, 180000);

    return sock;
  } catch (erro) {
    conectando = false;
    setEstado({ conexao: 'desconectado', ultimoErro: 'Erro ao conectar: ' + erro.message });
    return null;
  }
}

async function aguardarConectado(timeoutMs = 180000) {
  const fim = Date.now() + timeoutMs;
  while (Date.now() < fim) {
    if (estado.conexao === 'conectado' && sockAtual) return sockAtual;
    await core.sleep(1000);
  }
  throw new Error('tempo esgotado aguardando conexao do WhatsApp');
}

async function atualizarGrupos() {
  const s = await aguardarConectado();
  const grupos = await core.listarGrupos(s);
  core.salvarCacheGrupos(DIR, grupos);
  return grupos;
}

function arquivoSelecionado() {
  const config = core.carregarConfig(DIR);
  const caminho = core.selecionarArquivo(config);
  return caminho ? { caminho, nome: path.basename(caminho) } : null;
}

app.get('/api/estado', (req, res) => {
  const config = core.carregarConfig(DIR);
  const cache = core.lerCacheGrupos(DIR);
  const lista = core.prepararArquivos(config);
  res.json({
    ...estado,
    config,
    arquivo: lista ? { caminho: lista[0].caminho, nome: lista[0].nome, total: lista.length } : null,
    arquivos: lista ? lista.map((a) => ({ nome: a.nome })) : [],
    arquivosExtras: lista ? lista.slice(1).map((a) => ({ caminho: a.caminho, nome: a.nome })) : [],
    gruposCache: cache,
    job: job && job.ativo ? { ...job, erros: job.erros.slice(-10) } : job && !job.ativo ? job : null,
    log: core.lerLog(DIR, 80),
  });
});

app.post('/api/config', (req, res) => {
  const config = core.carregarConfig(DIR);
  const { pastaArquivos, mensagem, grupos, delayMinSegundos, delayMaxSegundos, pausarACadaXGrupos, pausaMinutos, arquivo, arquivosExtras, enviarTodas } = req.body || {};
  if (typeof pastaArquivos === 'string' && pastaArquivos.trim() !== '') config.pastaArquivos = pastaArquivos.trim();
  if (typeof arquivo === 'string') config.arquivo = arquivo.trim();
  if (typeof enviarTodas === 'boolean') config.enviarTodas = enviarTodas;
  if (Array.isArray(arquivosExtras)) config.arquivosExtras = arquivosExtras.map(String).filter((a) => a.trim() !== '');
  if (typeof mensagem === 'string') config.mensagens = mensagem.split('\n---\n').filter((m) => m.trim() !== '');
  if (Array.isArray(grupos)) config.grupos = grupos.map(String);
  if (Number.isFinite(delayMinSegundos)) config.delayMinSegundos = Math.max(1, delayMinSegundos);
  if (Number.isFinite(delayMaxSegundos)) config.delayMaxSegundos = Math.max(delayMinSegundos || 1, delayMaxSegundos);
  if (Number.isFinite(pausarACadaXGrupos)) config.pausarACadaXGrupos = Math.max(0, pausarACadaXGrupos);
  if (Number.isFinite(pausaMinutos)) config.pausaMinutos = Math.max(1, pausaMinutos);
  core.salvarConfig(DIR, config);
  res.json({ ok: true, config });
});

app.post('/api/atualizar-grupos', async (req, res) => {
  try {
    const grupos = await atualizarGrupos();
    res.json({ ok: true, total: grupos.length, grupos });
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});

app.post('/api/envio', async (req, res) => {
  if (job && job.ativo) {
    return res.status(409).json({ ok: false, erro: 'Ja existe um envio em andamento.' });
  }
  const modo = req.body?.modo === 'teste' ? 'teste' : 'real';
  const config = core.carregarConfig(DIR);
  const listaArquivos = core.prepararArquivos(config);
  if (!listaArquivos || listaArquivos.length === 0) {
    return res.status(400).json({ ok: false, erro: 'Nenhum arquivo (Excel/PDF) encontrado na pasta configurada.' });
  }
  if ((config.grupos || []).length === 0) {
    return res.status(400).json({ ok: false, erro: 'Nenhum grupo selecionado.' });
  }

  job = {
    ativo: true,
    modo,
    inicio: new Date().toISOString(),
    indice: 0,
    total: 0,
    ok: 0,
    falha: 0,
    atual: 'preparando...',
    status: 'preparando',
    resultado: null,
    erros: [],
    abort: false,
  };

  res.json({ ok: true, modo });

  try {
    const s = await aguardarConectado();
    if (modo === 'teste') {
      const gruposWa = await core.listarGrupos(s);
      const alvos = core.resolverAlvos(config, gruposWa);
      job.total = alvos.length;
      job.status = 'concluido';
      job.ativo = false;
      job.fim = new Date().toISOString();
      job.resultado = {
        modo,
        arquivo: listaArquivos[0].nome,
        arquivos: listaArquivos.map((a) => a.nome),
        mensagem: config.mensagens[0],
        alvos,
        mensagemNaoEnviada: true,
      };
      core.log(`[TESTE] Simulacao concluida: ${alvos.length} grupo(s), arquivo(s) ${listaArquivos.map((a) => a.nome).join(' + ')}. Nenhum envio.`, DIR);
      return;
    }

    const gruposWa = await core.listarGrupos(s);
    const alvos = core.resolverAlvos(config, gruposWa);
    if (alvos.length === 0) {
      job.status = 'erro';
      job.ativo = false;
      job.fim = new Date().toISOString();
      job.resultado = { erro: 'Nenhum dos grupos configurados foi encontrado. Atualize a lista de grupos.' };
      core.log('Nenhum destinatario valido encontrado.', DIR);
      return;
    }
    job.total = alvos.length;
    const resumo = await core.enviarArquivo(DIR, () => sockAtual, config, alvos, listaArquivos, {
      onProgress: (p) => {
        job.indice = p.indice;
        job.total = p.total;
        job.atual = p.atual;
        if (p.status === 'ok') job.ok++;
        if (p.status === 'falha') {
          job.falha++;
          job.erros.push(`${p.atual}: ${p.erro || 'erro'}`);
        }
        job.status = p.status;
      },
      abortCheck: () => job.abort,
    });
    job.status = resumo.abortado ? 'interrompido' : 'concluido';
    job.ativo = false;
    job.fim = new Date().toISOString();
    job.resultado = { modo: 'real', ...resumo };
  } catch (erro) {
    job.status = 'erro';
    job.ativo = false;
    job.fim = new Date().toISOString();
    job.resultado = { erro: erro.message };
    core.log('ERRO no envio: ' + erro.message, DIR);
  }
});

app.post('/api/parar', (req, res) => {
  if (job && job.ativo) {
    job.abort = true;
    return res.json({ ok: true, msg: 'Interrompendo apos o envio atual...' });
  }
  res.json({ ok: false, msg: 'Nenhum envio em andamento.' });
});

app.post('/api/job-limpar', (req, res) => {
  if (job && job.ativo) {
    return res.status(409).json({ ok: false, erro: 'Ha um envio em andamento.' });
  }
  job = null;
  res.json({ ok: true });
});

app.post('/api/enviar-texto', async (req, res) => {
  try {
    if (estado.conexao !== 'conectado' || !sockAtual) {
      return res.status(400).json({ ok: false, erro: 'WhatsApp nao conectado.' });
    }
    const grupo = String(req.body?.grupo || '').trim();
    const mensagem = String(req.body?.mensagem ?? '');
    if (!grupo || !mensagem) return res.status(400).json({ ok: false, erro: 'Grupo e mensagem obrigatorios.' });
    let jid = grupo;
    if (grupo === 'self') jid = (sockAtual.user && sockAtual.user.id) || '';
    if (!jid) return res.status(400).json({ ok: false, erro: 'JID invalido.' });
    const resultado = await sockAtual.sendMessage(jid, { text: mensagem });
    res.json({ ok: true, id: (resultado && resultado.key && resultado.key.id) || null });
  } catch (e) {
    res.status(400).json({ ok: false, erro: (e && e.message) ? e.message : String(e) });
  }
});

app.get('/abrir-pasta', (req, res) => {
  const caminho = String(req.query.caminho || '');
  if (!caminho || !fs.existsSync(caminho)) {
    return res.status(400).send('Pasta nao encontrada: ' + caminho);
  }
  require('child_process').exec('explorer "' + caminho + '"');
  res.send('<script>window.close()</script>Pasta aberta.');
});

app.post('/api/qr-escaneado', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/agendamento', (req, res) => {
  const config = core.carregarConfig(DIR);
  const { ativo, horario } = req.body || {};
  if (typeof horario === 'string') {
    if (horario !== '' && !/^\d{1,2}:\d{2}$/.test(horario)) {
      return res.status(400).json({ ok: false, erro: 'Horario invalido. Use HH:MM (ex: 07:30).' });
    }
    config.horarioEnvio = horario === '' ? '' : ('0' + horario).slice(-5);
  }
  if (typeof ativo === 'boolean') {
    config.horarioEnvio = ativo ? (config.horarioEnvio || '07:30') : '';
  }
  core.salvarConfig(DIR, config);
  res.json({ ok: true, config });
});

app.get('/api/log', (req, res) => {
  res.json({ linhas: core.lerLog(DIR, 200) });
});

setInterval(() => {
  const config = core.carregarConfig(DIR);
  if (!config.horarioEnvio || !/^\d{1,2}:\d{2}$/.test(config.horarioEnvio)) return;
  if (job && job.ativo) return;
  const agora = new Date();
  const hhmm = String(agora.getHours()).padStart(2, '0') + ':' + String(agora.getMinutes()).padStart(2, '0');
  const hoje = agora.toDateString();
  if (hhmm === config.horarioEnvio && ultimoDiaAgendado !== hoje) {
    ultimoDiaAgendado = hoje;
    core.log(`>>> Disparo agendado (${config.horarioEnvio}) iniciando...`, DIR);
    fetch(`http://localhost:${PORTA}/api/envio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modo: 'real' }),
    }).catch((e) => core.log('ERRO ao iniciar envio agendado: ' + e.message, DIR));
  }
}, 30000);

conectar().catch(() => {});

app.listen(PORTA, '127.0.0.1', () => {
  console.log(`\n=== DASHBOARD DISPONIVEL: http://localhost:${PORTA} ===\n`);
  console.log('(deixe esta janela aberta enquanto usa o disparador)\n');
}).on('error', (erro) => {
  if (erro.code === 'EADDRINUSE') {
    console.log('Porta 3000 ja em uso — outra instancia esta no ar. Encerrando esta.');
    process.exit(0);
  }
  throw erro;
});

// O servidor vivo e o dono da porta: qualquer outro "node server.js" e um zumbi.
// Sniper: a cada 60s mata os outros e registra no log quem eram (com o pai).
// O comando roda de um arquivo .ps1 para nao sofrer com aspas de shell em cadeia.
setInterval(() => {
  const cp = require('child_process');
  const ps = path.join(__dirname, 'sniper.ps1');
  cp.exec('powershell -NoProfile -ExecutionPolicy Bypass -File "' + ps + '" ' + process.pid, { windowsHide: true }, (err, stdout) => {
    if (err) {
      try {
        fs.appendFileSync(path.join(DIR, 'disparo.log'), '[' + new Date().toLocaleString('pt-BR') + '] SNIPER ERRO: ' + err.message + '\n');
      } catch (_) {}
      return;
    }
    const linhas = (stdout || '').trim().split('\n').filter((l) => l.trim() !== '');
    for (const linha of linhas) {
      const partes = linha.trim().split('|');
      const pid = parseInt(partes[0], 10);
      if (!Number.isFinite(pid)) continue;
      try { process.kill(pid); } catch (e) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
      try {
        fs.appendFileSync(path.join(DIR, 'disparo.log'), '[' + new Date().toLocaleString('pt-BR') + '] SNIPER: zumbi ' + partes[0] + ' (pai ' + partes[1] + ', nascido ' + partes[2] + ') eliminado\n');
      } catch (_) {}
    }
  });
}, 60000).unref();
