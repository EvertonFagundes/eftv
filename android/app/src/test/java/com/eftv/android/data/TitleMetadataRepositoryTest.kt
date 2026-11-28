package com.eftv.android.data

import org.junit.Assert.assertEquals
import org.junit.Test

class TitleMetadataRepositoryTest {

    @Test
    fun `limpa prefixo, qualidade e ano do titulo`() {
        val (titulo, ano) = TitleMetadataRepository.limparTitulo(
            "Filmes | Oppenheimer (2023) 4K",
        )

        assertEquals("Oppenheimer", titulo)
        assertEquals(2023, ano)
    }

    @Test
    fun `remove marcador de episodio`() {
        val (titulo, ano) = TitleMetadataRepository.limparTitulo(
            "The Walking Dead S01E02 Guts",
        )

        assertEquals("The Walking Dead Guts", titulo)
        assertEquals(0, ano)
    }

    @Test
    fun `ano solto tambem vira metadado`() {
        val (titulo, ano) = TitleMetadataRepository.limparTitulo("Duna 2021")

        assertEquals("Duna", titulo)
        assertEquals(2021, ano)
    }
}
