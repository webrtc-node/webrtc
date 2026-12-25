#pragma once

#include <cstdint>
#include <string>

namespace webrtc_node {

struct CertificateMaterial {
	std::string certificatePem;
	std::string keyPem;
	std::string fingerprint;
	double expires = 0;
};

// Removes the OpenSSL errors added during its lifetime. A build that shares
// OpenSSL with Node.js also shares the error queue of each thread, and Node.js
// aborts when WebCrypto finds an error there that it did not cause.
class OpenSslErrorScope {
public:
	OpenSslErrorScope();
	~OpenSslErrorScope();
	OpenSslErrorScope(const OpenSslErrorScope &) = delete;
	OpenSslErrorScope &operator=(const OpenSslErrorScope &) = delete;
};

CertificateMaterial GenerateCertificateMaterial(const std::string &algorithm,
                                                uint32_t modulusLength, double expiresMs);
CertificateMaterial ImportCertificateMaterial(const std::string &certificatePem,
                                               const std::string &keyPem);

} // namespace webrtc_node
