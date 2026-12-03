variable "regiao" {
  type    = string
  default = "us-east-1"
}

variable "prefixo" {
  type    = string
  default = "naregua"
}

variable "ambiente" {
  type    = string
  default = "dev"
}

variable "sessao_ativa" {
  type        = bool
  default     = true
  description = <<-TXT
    false zera as tarefas e desliga o Auto Scaling. É o primeiro passo do
    encerramento: com wait_for_steady_state, o apply bloqueia até as
    tarefas drenarem (doc 05, §6.4).
  TXT
}

variable "snapshot_sessao" {
  type        = string
  default     = ""
  description = "AAAAMMDD-HHMM do snapshot a restaurar na retomada. Vazio cria banco limpo."
}

variable "imagem_tag" {
  type        = string
  default     = "latest"
  description = "Tag da imagem no ECR; o CI usa o SHA do commit"
}

variable "bucket_state" {
  type        = string
  description = "Bucket criado pelo bootstrap; vem do -backend-config no init"
}

variable "usar_cloudfront" {
  type        = bool
  default     = true
  description = <<-TXT
    false quando a conta nao permite CloudFront. O AWS Academy Learner
    Lab e esse caso: nem ListDistributions passa. Com false, o ALB e a
    entrada direta e o frontend estatico fica sem destino na nuvem -
    diferenca registrada na ADR-014.
  TXT
}

variable "usar_cloud_map" {
  type        = bool
  default     = true
  description = <<-TXT
    false troca o Cloud Map pelo ALB como caminho até as tarefas.

    Não é preferência: o papel `voclabs` do AWS Academy Learner Lab nega
    `servicediscovery:CreatePrivateDnsNamespace` e `CreateHttpNamespace`.
    Conferido em 03/12/2026 na conta 227895737777 — as duas chamadas
    voltam AccessDeniedException. Com o padrão `true` o apply morre
    depois de criar 81 dos 103 recursos, e a camada fica pela metade.

    Com false:
      - o Prometheus raspa `/api/<servico>/metricas` pelo ALB, em vez de
        resolver o nome de cada tarefa por DNS;
      - o Grafana acha o Prometheus em `/prometheus` do mesmo ALB.

    A perda é real e precisa ser dita na banca: pelo ALB cada raspagem
    cai numa tarefa sorteada, então com mais de uma tarefa por serviço a
    série fica intercalada entre elas. Para o ambiente de demonstração,
    que roda uma tarefa por serviço, o número é o mesmo.
  TXT
}
