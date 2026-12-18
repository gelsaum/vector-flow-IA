# VectorFlow Bot

Bot de atendimento e agendamento pelo WhatsApp em português e espanhol. Recebe mensagens pela Evolution API, usa IA para interpretar texto, áudio e imagens e consulta o Urutau ERP para verificar horários e alterar reservas. O SQLite armazena sessões, histórico e lembretes.

## Requisitos

- Node.js 20.17.0 ou superior e npm. A suíte foi executada com Node.js 24.
- Uma instância da Evolution API v2 já conectada ao WhatsApp.
- URL e chave da API de agenda do Urutau.
- Credenciais de pelo menos um provedor de IA. A disponibilidade de áudio e visão depende dos provedores e modelos configurados.

## Instalação

Na raiz do repositório, instale as dependências registradas no lockfile.

```sh
npm ci
```

Se ainda não existir um `.env`, copie o [arquivo de exemplo](.env.example). No PowerShell:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Preencha as variáveis de acordo com o ambiente.

| Área | Variáveis | Configuração |
| --- | --- | --- |
| Servidor | `HOST`, `PORT`, `WEBHOOK_SECRET` | O exemplo escuta em `127.0.0.1:3007`. Use um segredo longo e aleatório para autenticar o webhook. |
| Evolution API | `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE_NAME` | Use a URL e as credenciais da Evolution e o nome exato da instância associada ao WhatsApp. |
| Urutau ERP | `URUTAU_API_URL`, `URUTAU_API_KEY`, `DEFAULT_SERVICIO_ID` | Informe a URL base da API de agenda e a chave do negócio. Use um ID válido para o serviço padrão. |
| IA | `AI_PROVIDER` e a chave correspondente | Escolha `gemini`, `openai`, `groq` ou `deepseek` e preencha a respectiva variável `*_API_KEY`. O exemplo lista as variáveis de modelo. |
| SQLite | `DATABASE_PATH` | Use um caminho gravável e persistente. O exemplo usa `./sessions.sqlite`. |
| Identidade do negócio | `BUSINESS_NAME`, `BUSINESS_NICHE`, `BUSINESS_EMOJI` | Personalize o nome, o segmento e o emoji das mensagens. |
| Telegram (opcional) | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Preencha ambos para receber alertas. Use `TELEGRAM_ALERTS_ENABLED=false` para desativá-los. |

As operações de agenda e lembretes usam o fuso `America/Asuncion`. Mantenha as credenciais no `.env` local ou no gerenciador de segredos do ambiente.

## Iniciar e configurar o webhook

1. Inicie o bot com `npm start`.
2. Na instância da Evolution API, configure o envio do evento `MESSAGES_UPSERT` para a URL completa do bot, por exemplo, `https://bot.exemplo.com/webhook`. Se a configuração oferecer um modo que acrescenta o nome do evento à URL, desative-o para usar a rota fixa `/webhook`.
3. Garanta que a requisição chegue com o header `X-Webhook-Secret` igual ao `WEBHOOK_SECRET`. O bot também aceita `apikey` como alternativa quando o valor coincide com esse segredo. Se o emissor não permitir configurar o header, use um intermediário que autentique a origem antes de encaminhar a requisição com o segredo.
4. Se a Evolution rodar em outro ambiente, use uma URL HTTPS alcançável por ela. Para desenvolvimento local, `start-tunnel.bat` abre um túnel ngrok na porta `3007` quando o ngrok está instalado e configurado. Em produção, use um proxy HTTPS reverso.
5. Envie uma mensagem de teste ao número conectado e confira a resposta no WhatsApp. Você pode pedir horários disponíveis para verificar também a consulta ao ERP.

## Horários e serviços combinados

O bot verifica se todos os minutos do atendimento estão livres para o profissional. Quando há vagas de manhã e à tarde, pergunta qual turno o cliente prefere e sugere o primeiro início disponível em cada turno. Ao receber a preferência, consulta a agenda novamente e mostra as faixas de início possíveis, separadas por pausas e reservas. O cliente também pode digitar um horário como `7:30`, `7h30` ou `07:32` para verificar esse início exato. A reserva passa por nova validação ao confirmar.

Na API v1 do Urutau, cada reserva tem um serviço. Para corte de 25 minutos, barba de 15 e sobrancelhas de 5 às 10h, a agenda deve mostrar três reservas consecutivas, das 10h às 10h25, das 10h25 às 10h40 e das 10h40 às 10h45. O prefixo de grupo nas observações vincula as partes. Preserve esse prefixo se editar a agenda manualmente. O WhatsApp usa o primeiro código e envia um único lembrete. Cancelamentos e reagendamentos pelo bot abrangem o grupo.

Como as gravações são separadas, uma falha de rede pode deixar um grupo incompleto. Se houver um aviso de revisão, confira todas as partes no Urutau antes de repetir a operação. Em caso de recusa explícita durante a criação, o bot tenta cancelar as partes que acabou de gravar. Nas reservas antigas, o bot protege o tempo adicional quando reconhece a lista de serviços nas observações. Essa proteção vale para o bot e não altera a agenda já gravada no ERP.

## Verificação e diagnóstico

```sh
npm test
```

A suíte usa bancos SQLite temporários e simula as integrações externas. Para conferir o ambiente em execução:

- **Servidor acessível.** A rota `GET /` confirma que o servidor HTTP responde. Use `GET /readyz` para verificar se o bot está pronto para receber eventos.
- **Webhook retorna `401`.** Confira se o header de autenticação chega ao bot e se seu valor coincide com `WEBHOOK_SECRET`.
- **Webhook retorna `503`.** Confira a prontidão do serviço e se o caminho do SQLite está disponível para escrita. Verifique a política de novas tentativas do emissor.
- **Webhook retorna `200`, mas o bot não responde.** Confira o evento recebido, o nome da instância e os logs do bot. Os eventos aceitos são gravados na fila antes da resposta HTTP. O atendimento acontece em segundo plano.
- **Falhas na agenda.** Confira a URL, a chave do Urutau e as mensagens de inicialização sobre o tenant e a filial.

## Operar a fila

- Consulte `GET /webhook/metrics` com o mesmo header de autenticação do webhook. A resposta inclui a quantidade pendente (`pending`), a idade em milissegundos da pendência mais antiga (`oldestPendingMs`) e a quantidade de falhas definitivas retidas (`dead`).
- Mantenha o arquivo do SQLite em armazenamento persistente e execute uma instância do bot por banco. O bot retoma mensagens pendentes após reinícios, agrupa mensagens próximas da mesma conversa e deduplica entregas pelo ID da mensagem e pela instância.
- Se a fila esgotar as tentativas ou detectar uma falha que exige revisão, consulte o identificador do evento nos logs e, se configurado, no Telegram. O conteúdo de uma falha fica disponível no SQLite por até sete dias. Os identificadores das entregas encerradas são mantidos por 30 dias para deduplicação.
- Se o resultado de uma alteração no Urutau ficar incerto, confira a agenda antes de repetir a solicitação. O bot registra a operação em `ErpMutations` e exige evidência do resultado no ERP antes de confirmar uma operação que ficou pendente de revisão. Em um reagendamento parcial, a nova reserva pode estar ativa enquanto a antiga ainda aparece no ERP.
- Uma interrupção entre o envio da resposta ao WhatsApp e o registro de conclusão da fila pode resultar em uma resposta duplicada ao retomar o evento.

## Lista de espera

O bot consulta o Urutau ao iniciar e a cada cinco minutos quando há inscrições pendentes. Cancelamentos e reagendamentos feitos pelo bot também disparam uma consulta. O aviso informa uma vaga compatível com a data e as preferências registradas. A reserva continua sujeita à disponibilidade e à confirmação do cliente.

Cada inscrição gera um aviso. Se a Evolution não confirmar o recebimento do envio, o bot registra a falha para revisão e evita repetir uma mensagem que pode já ter chegado.

## Uso da IA

Pedidos simples de endereço, horário de funcionamento e lista de serviços podem ser respondidos com dados do Urutau. O mesmo vale para consultas de vagas com data, serviço e profissional identificados, como “Quais horários amanhã para corte de cabelo com Gelson?”. Pedidos ambíguos, áudios e confirmações continuam no fluxo de atendimento próprio.

A rota autenticada `GET /ai/metrics` usa o mesmo header do webhook. Ela indica quantos turnos foram atendidos diretamente, quantas chamadas à LLM foram feitas, os tokens informados pelos provedores e a latência de processamento dos últimos 256 turnos. As métricas ficam em memória e reiniciam quando o processo é reiniciado. A latência começa quando o turno agrupado é processado e inclui o envio da resposta.

## Documentação complementar

- [Integração com a API de agenda do Urutau](GUIA_INTEGRACION_API_AGENDA.md)
- [Configuração dos alertas pelo Telegram](GUIA_TELEGRAM_ALERTAS.md)
