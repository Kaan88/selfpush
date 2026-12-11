package io.github.kaan88.selfpush.data

import org.junit.Assert.assertEquals
import org.junit.Test

class PathsTest {
    @Test fun keepsFoldersButNothingThatClimbsOut() {
        assertEquals(emptyList<String>() to "a.txt", Paths.split(null, "a.txt"))
        assertEquals(listOf("photos", "2026") to "b.txt", Paths.split("photos/2026/b.txt", "b.txt"))
        assertEquals(listOf("etc") to "passwd", Paths.split("../../etc/passwd", "x"))
        assertEquals(listOf("abs", "c_d") to "e_.txt", Paths.split("/abs/./c:d/e?.txt", "x"))
        assertEquals(listOf("a", "hidden") to "f", Paths.split("a/../.hidden/f", "x"))
        assertEquals(8, Paths.split("1/2/3/4/5/6/7/8/9/10/f", "x").first.size)
    }
}
