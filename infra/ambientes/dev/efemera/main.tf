# CAMADA 3 — Efêmera. É esta que o `destroy` leva ao fim de cada sessão.
#
# Aqui fica só o que pode nascer de novo: rede, banco, cache, balanceador
# e as tarefas. O que precisa sobreviver está na camada persistente.
#
# Operada por `terraform -chdir=.../efemera`, com state próprio. Nunca por
# `-target=module.efemera`: um diretório chamado `efemera/` NÃO cria esse
# endereço, que exigiria um bloco `module` num módulo pai.

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

provider "aws" {
  region = var.regiao
}

locals {
  nome = "${var.prefixo}-${var.ambiente}"

  # Inventário do doc 05, §3.1 — os oito serviços.
  #
  # O AGD leva 2 tarefas e o dobro de CPU por ser o único que vê rajada:
  # todo mundo marca no mesmo horário de pico. Os demais têm carga
  # previsível.
  #
  # `http = false` marca quem não atende requisição. O NOT só consome
  # fila, de propósito (RNF-008: falha de notificação não pode impedir
  # agendamento), então não ganha target group, nem regra no ALB, nem
  # health check por `/saude`, e o Prometheus não o raspa.
  servicos = {
    auth = { porta = 3001, cpu = 256, memoria = 512, tarefas = 1, http = true }
    bar  = { porta = 3002, cpu = 256, memoria = 512, tarefas = 1, http = true }
    cat  = { porta = 3003, cpu = 256, memoria = 512, tarefas = 1, http = true }
    agd  = { porta = 3004, cpu = 512, memoria = 1024, tarefas = 2, http = true }
    ava  = { porta = 3005, cpu = 256, memoria = 512, tarefas = 1, http = true }
    pag  = { porta = 3006, cpu = 256, memoria = 512, tarefas = 1, http = true }
    ass  = { porta = 3007, cpu = 256, memoria = 512, tarefas = 1, http = true }
    not  = { porta = null, cpu = 256, memoria = 512, tarefas = 1, http = false }
  }

  # Quem atende HTTP. Usado onde a porta é obrigatória: alvo do ALB,
  # regra de roteamento e alvo do Prometheus.
  com_http = { for nome, cfg in local.servicos : nome => cfg if cfg.http }

  filas   = data.terraform_remote_state.persistente.outputs.filas
  topicos = data.terraform_remote_state.persistente.outputs.topicos

  # Quem publica o quê. O nome da variável é derivado do tipo do evento
  # (`ARN_TOPICO_<TIPO>`) pela mesma regra que `ligarPublicador` usa para
  # lê-la -- é isso que impede o Terraform e o código de divergirem sem
  # ninguém notar. Serviço que não grava outbox fica de fora e o
  # publicador dele nem liga.
  eventos_publicados = {
    auth = ["conta_criada"]
    bar  = ["membro_aceito"]
    cat  = ["expediente_mudou"]
    agd  = ["agendamento_criado", "agendamento_cancelado", "atendimento_concluido"]
    ass  = ["assinatura_criada", "assinatura_ativada", "assinatura_encerrada"]
    ava  = []
    pag  = []
    not  = []
  }

  ambiente_de_topico = {
    for servico, eventos in local.eventos_publicados :
    servico => [
      for evento in eventos : {
        name  = "ARN_TOPICO_${upper(evento)}"
        value = local.topicos[replace(evento, "_", "-")]
      }
    ]
  }

  # O que cada serviço precisa saber da mensageria. Lista vazia para quem
  # não consome nada — `concat` com vazio não muda o ambiente.
  # O nome da variável é o que o SERVIÇO lê, não um nome escolhido aqui.
  # Os anteriores eram `FILA_CONTA_CRIADA` e `FILA_ESPELHAR_EXPEDIENTE`, e
  # o código lê `URL_FILA_*`: a variável chegava ao contêiner com outro
  # nome e o consumidor caía no padrão `localhost:4566`, que na AWS não
  # existe. Conferido um por um com `grep process.env.URL_FILA`.
  ambiente_de_fila = {
    auth = []
    bar = [
      { name = "URL_FILA_CONTA_CRIADA", value = local.filas["bar-conta-criada"] },
    ]
    cat = [
      { name = "URL_FILA_MEMBRO_ACEITO", value = local.filas["cat-espelhar-membro"] },
    ]
    agd = [
      { name = "URL_FILA_EXPEDIENTE_MUDOU", value = local.filas["agd-espelhar-expediente"] },
    ]
    ava = [
      { name = "URL_FILA_ATENDIMENTO_CONCLUIDO", value = local.filas["ava-liberar-avaliacao"] },
    ]
    pag = []
    ass = [
      { name = "URL_FILA_AGENDAMENTO_CRIADO", value = local.filas["ass-descontar-uso"] },
      { name = "URL_FILA_AGENDAMENTO_CANCELADO", value = local.filas["ass-devolver-uso"] },
    ]
    # Uma fila por evento, porque o NOT monta um consumidor por tipo e
    # cada um chama o seu tratador sem olhar o tipo da mensagem.
    not = [
      { name = "URL_FILA_AGENDAMENTO_CRIADO", value = local.filas["not-agendamento-criado"] },
      { name = "URL_FILA_AGENDAMENTO_CANCELADO", value = local.filas["not-agendamento-cancelado"] },
      { name = "URL_FILA_ATENDIMENTO_CONCLUIDO", value = local.filas["not-atendimento-concluido"] },
    ]
  }

}

# A camada efêmera LÊ a persistente, nunca o contrário: se fosse o
# inverso, destruir a efêmera pediria para recriar a persistente.
data "terraform_remote_state" "persistente" {
  backend = "s3"
  config = {
    bucket = var.bucket_state
    key    = "dev/persistente.tfstate"
    region = var.regiao
  }
}

# O Learner Lab NÃO permite criar role IAM. A LabRole já existe na conta e
# é a única utilizável — está declarado como restrição no doc 05, §3.6.
data "aws_iam_role" "lab" {
  name = "LabRole"
}

output "url_alb" { value = aws_lb.principal.dns_name }
output "url_cloudfront" {
  value = var.usar_cloudfront ? aws_cloudfront_distribution.principal[0].domain_name : null
}
output "endpoint_banco" { value = aws_db_instance.principal.endpoint }
