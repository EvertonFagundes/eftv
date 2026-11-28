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
    fun `remove prefixo de grupo e genero`() {
        assertEquals(
            "Matrix",
            TitleMetadataRepository.limparTitulo("Filmes | Ação: Matrix").first,
        )
        assertEquals(
            "Breaking Bad",
            TitleMetadataRepository.limparTitulo("Séries | Drama: Breaking Bad S01E01").first,
        )
        assertEquals(
            "Matrix",
            TitleMetadataRepository.limparTitulo("Ação: Matrix").first,
        )
    }

    @Test
    fun `remove marcador de episodio e o titulo do episodio`() {
        val (titulo, ano) = TitleMetadataRepository.limparTitulo(
            "The Walking Dead S01E02 Guts",
        )

        assertEquals("The Walking Dead", titulo)
        assertEquals(0, ano)
    }

    @Test
    fun `preserva anos que fazem parte do titulo`() {
        assertEquals(
            "Blade Runner 2049",
            TitleMetadataRepository.limparTitulo("Blade Runner 2049 (2017)").first,
        )
        assertEquals(
            2017,
            TitleMetadataRepository.limparTitulo("Blade Runner 2049 (2017)").second,
        )
        assertEquals(
            "2012",
            TitleMetadataRepository.limparTitulo("2012 (2009)").first,
        )
        assertEquals(
            2009,
            TitleMetadataRepository.limparTitulo("2012 (2009)").second,
        )
        assertEquals(
            "1917",
            TitleMetadataRepository.limparTitulo("1917").first,
        )
        assertEquals(
            "2001: A Space Odyssey",
            TitleMetadataRepository.limparTitulo("2001: A Space Odyssey").first,
        )
    }

    @Test
    fun `ano solto tambem vira metadado`() {
        val (titulo, ano) = TitleMetadataRepository.limparTitulo("Duna 2021")

        assertEquals("Duna", titulo)
        assertEquals(2021, ano)
    }
}
