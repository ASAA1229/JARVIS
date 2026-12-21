package com.jarvis.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerAddressTest {
    @Test fun acceptsLanIpv4WithPort() {
        assertEquals("https://192.168.29.185:3443", ServerAddress.normalize("https://192.168.29.185:3443"))
    }

    @Test fun acceptsPublicHostname() {
        assertEquals("https://jarvis.1-2-3-4.sslip.io", ServerAddress.normalize("https://jarvis.1-2-3-4.sslip.io"))
        assertEquals("https://jarvis.example.com:8443", ServerAddress.normalize(" HTTPS://Jarvis.Example.com:8443/ "))
    }

    @Test fun refusesPlainHttp() {
        assertNull(ServerAddress.normalize("http://jarvis.example.com"))
        assertNull(ServerAddress.normalize("http://192.168.1.2:3000"))
        assertNull(ServerAddress.normalize("jarvis.example.com"))
    }

    @Test fun refusesPathQueryFragmentAndUserinfo() {
        assertNull(ServerAddress.normalize("https://jarvis.example.com/api"))
        assertNull(ServerAddress.normalize("https://jarvis.example.com?x=1"))
        assertNull(ServerAddress.normalize("https://jarvis.example.com#frag"))
        assertNull(ServerAddress.normalize("https://user:pass@jarvis.example.com"))
        assertNull(ServerAddress.normalize("https://user@jarvis.example.com"))
    }

    @Test fun refusesBareSchemeBlankAndMalformedHosts() {
        assertNull(ServerAddress.normalize("https://"))
        assertNull(ServerAddress.normalize(""))
        assertNull(ServerAddress.normalize("   "))
        assertNull(ServerAddress.normalize(null))
        assertNull(ServerAddress.normalize("https://999.1.1.1:3443"))
        assertNull(ServerAddress.normalize("https://bad_host.example"))
        assertNull(ServerAddress.normalize("https://-bad.example"))
        assertNull(ServerAddress.normalize("https://jarvis.example.com:99999"))
        assertNull(ServerAddress.normalize("https://jarvis.example.com:"))
    }

    @Test fun initialValuePrefersSavedThenBuildDefault() {
        assertEquals("https://saved.example", ServerAddress.initialValue("https://saved.example", "https://default.example"))
        assertEquals("https://default.example", ServerAddress.initialValue("https://", "https://default.example"))
        assertEquals("https://default.example", ServerAddress.initialValue(null, "https://default.example"))
        assertEquals("", ServerAddress.initialValue("https://", ""))
    }

    @Test fun displayHostDropsScheme() {
        assertEquals("jarvis.example.com", ServerAddress.displayHost("https://jarvis.example.com"))
        assertNull(ServerAddress.displayHost("http://jarvis.example.com"))
    }

    @Test fun guidedFlowPicksTheNextStep() {
        assertEquals(ConnectStep.SERVER, ConnectFlow.current(serverValid = false, hasEnrollmentDetails = false, requestPending = false, enrolled = false))
        assertEquals(ConnectStep.LINK, ConnectFlow.current(serverValid = true, hasEnrollmentDetails = false, requestPending = false, enrolled = false))
        assertEquals(ConnectStep.REQUEST, ConnectFlow.current(serverValid = true, hasEnrollmentDetails = true, requestPending = false, enrolled = false))
        assertEquals(ConnectStep.APPROVAL, ConnectFlow.current(serverValid = true, hasEnrollmentDetails = true, requestPending = true, enrolled = false))
        assertEquals(ConnectStep.CONNECTED, ConnectFlow.current(serverValid = false, hasEnrollmentDetails = false, requestPending = false, enrolled = true))
    }
}
