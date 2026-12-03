-- Identificador próprio do convite.
--
-- A chave de `membro` é (id_barbearia, id_conta), e é ela que impede a
-- mesma pessoa de ter dois papéis na mesma casa. Mas o convite é algo que
-- se aceita por link — POST /membros/:id/aceitar — e expor a chave
-- composta na URL obrigaria a tela a carregar dois ids para uma coisa só.
-- O id novo é só endereço; a regra continua na chave composta.
ALTER TABLE membro ADD COLUMN id UUID NOT NULL DEFAULT uuid_generate_v4();
ALTER TABLE membro ADD CONSTRAINT membro_id_unico UNIQUE (id);
