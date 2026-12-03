# Security groups.
#
# Três buracos da primeira versão do desenho foram corrigidos aqui, e os
# três impediriam o próprio sistema de funcionar (doc 05, §4.2):
#
#  1. sg-ecs não aceitava conexão de sg-ecs. Chamada entre serviços — o AGD
#     consultando o AUTH — seria bloqueada. Security group NÃO libera
#     tráfego entre membros por padrão; a regra precisa referenciar o
#     próprio grupo.
#  2. sg-alb não tinha saída para o monitoramento, que fica atrás dele.
#  3. sg-monitoramento não tinha saída para a internet, e a tarefa não
#     conseguiria nem puxar a própria imagem do ECR.

resource "aws_security_group" "alb" {
  name        = "${local.nome}-alb"
  description = "Entrada HTTPS vinda do CloudFront"
  vpc_id      = aws_vpc.principal.id
}

resource "aws_security_group" "ecs" {
  name        = "${local.nome}-ecs"
  description = "Tarefas dos servicos"
  vpc_id      = aws_vpc.principal.id
}

resource "aws_security_group" "rds" {
  name        = "${local.nome}-rds"
  description = "PostgreSQL; so aceita do ECS"
  vpc_id      = aws_vpc.principal.id
}

resource "aws_security_group" "redis" {
  name        = "${local.nome}-redis"
  description = "ElastiCache; so aceita do ECS"
  vpc_id      = aws_vpc.principal.id
}

# ── ALB ────────────────────────────────────────────────────────────────
resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
  description       = "CloudFront chega por aqui"
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
  description       = "redireciona para 443"
}

resource "aws_vpc_security_group_egress_rule" "alb_para_ecs" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 3000
  to_port                      = 3010
  ip_protocol                  = "tcp"
  description                  = "portas das aplicacoes e do Grafana"
}

# ── ECS ────────────────────────────────────────────────────────────────
resource "aws_vpc_security_group_ingress_rule" "ecs_do_alb" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = 3000
  to_port                      = 3010
  ip_protocol                  = "tcp"
}

# O buraco nº 1: sem esta regra, AGD -> AUTH não passa.
resource "aws_vpc_security_group_ingress_rule" "ecs_de_si_mesmo" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 3000
  to_port                      = 3010
  ip_protocol                  = "tcp"
  description                  = "chamadas entre servicos"
}

resource "aws_vpc_security_group_egress_rule" "ecs_para_si_mesmo" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 3000
  to_port                      = 3010
  ip_protocol                  = "tcp"
}

# ── Prometheus: a porta 9090 ───────────────────────────────────────────
#
# O buraco nº 2. Todas as regras acima vão de 3000 a 3010, que cobre as
# aplicações e o Grafana. O Prometheus escuta na 9090 e ficava de fora —
# o ALB respondia 504 na rota `/prometheus` e o alvo aparecia
# `unhealthy / Target.Timeout`, sem nenhum log do lado do Prometheus,
# porque o pacote nunca chegava nele.
#
# Não é consequência de trocar Cloud Map por ALB: com Cloud Map o
# Grafana falaria com `prometheus.naregua-dev.local:9090` e bateria na
# mesma parede. O painel subia, a fonte de dados aparecia configurada, e
# todo gráfico ficava vazio — a forma de falhar que mais parece que está
# tudo certo.
#
# Portas separadas em vez de alargar a faixa para 3000-9090: assim fica
# escrito QUEM abre o quê. Uma faixa de seis mil portas esconderia a
# próxima porta aberta sem querer.

resource "aws_vpc_security_group_egress_rule" "alb_para_prometheus" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 9090
  to_port                      = 9090
  ip_protocol                  = "tcp"
  description                  = "ALB para o Prometheus, rota /prometheus"
}

resource "aws_vpc_security_group_ingress_rule" "prometheus_do_alb" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = 9090
  to_port                      = 9090
  ip_protocol                  = "tcp"
  description                  = "entrada do ALB na porta do Prometheus"
}

# Grafana -> Prometheus dentro da VPC. Vale nos dois modos: por Cloud Map
# o endereço é o nome DNS interno, sem ele é o ALB, e nos dois a conexão
# final chega na 9090 de uma tarefa deste mesmo grupo.
resource "aws_vpc_security_group_ingress_rule" "prometheus_do_ecs" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 9090
  to_port                      = 9090
  ip_protocol                  = "tcp"
  description                  = "Grafana para o Prometheus"
}

resource "aws_vpc_security_group_egress_rule" "ecs_para_prometheus" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 9090
  to_port                      = 9090
  ip_protocol                  = "tcp"
  description                  = "saida para a porta do Prometheus"
}

resource "aws_vpc_security_group_egress_rule" "ecs_para_rds" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.rds.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "ecs_para_redis" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.redis.id
  from_port                    = 6379
  to_port                      = 6379
  ip_protocol                  = "tcp"
}

# 443 para fora cobre ECR, SNS, SQS, S3, CloudWatch e a BrasilAPI — todos
# serviços regionais ou externos alcançados por HTTPS.
resource "aws_vpc_security_group_egress_rule" "ecs_https" {
  security_group_id = aws_security_group.ecs.id
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
  description       = "ECR, SNS, SQS, S3, logs e BrasilAPI"
}

# Saída na 80, só no modo sem Cloud Map.
#
# Ali o Prometheus raspa `/api/<servico>/metricas` pelo ALB, e o listener
# do ALB está na 80 (o TLS termina no CloudFront). A saída acima cobre só
# a 443, então toda raspagem morria com `context deadline exceeded` — o
# Prometheus de pé, a configuração certa, os sete alvos listados, e todos
# `down`.
#
# O caminho é feio e está dito aqui de propósito: a tarefa vive em
# subrede privada, então o pacote sai pelo NAT, vai até a internet e
# volta pelo endereço público do ALB. Com Cloud Map isso não acontece —
# lá o Prometheus fala direto com o IP privado da tarefa, nas portas
# 3000-3010 que as regras acima já abrem. É mais uma linha do preço de
# não poder criar namespace no Learner Lab.
resource "aws_vpc_security_group_egress_rule" "ecs_para_alb_publico" {
  count             = var.usar_cloud_map ? 0 : 1
  security_group_id = aws_security_group.ecs.id
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
  description       = "Prometheus raspa os servicos pelo ALB"
}

# ── Dados ──────────────────────────────────────────────────────────────
# Nenhuma regra de saída: o banco não inicia conexão.
resource "aws_vpc_security_group_ingress_rule" "rds_do_ecs" {
  security_group_id            = aws_security_group.rds.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "redis_do_ecs" {
  security_group_id            = aws_security_group.redis.id
  referenced_security_group_id = aws_security_group.ecs.id
  from_port                    = 6379
  to_port                      = 6379
  ip_protocol                  = "tcp"
}
