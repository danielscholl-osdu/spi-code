---
title: Move a fork to a new library or Spring Boot line
when: an upstream sync changes Spring Boot, Java or os-core-common, or a service fails to start after a dependency bump
checked: the maintainer's ruling of 2026-11-16 and the storage and entitlements cascades since
---

core-lib-azure 5.x is the Spring Boot 4 line, and 4.x is the Spring Boot 3.5 line.

When an upstream batch moves the root pom's Spring Boot major, move the provider's core-lib-azure major in the same cascade, on fork_integration. It cannot go ahead on main, because main still builds against the old root pom.

The root pom is upstream's, so the provider's pom is where the fork aligns. A child's BOM import beats the parent's BOM import. A parent's explicit dependencyManagement entry beats a child's BOM import, so for those override the parent's version property.

os-core-common and core-lib-azure have to be a pair that links. Build, unit tests and the cascade's validation can all pass while the service dies at startup on a missing bean or class, and only Deploy and Test catches that. Check the pair against each other before pinning, and treat a startup failure after a bump as a pairing problem first.

The stack's download init containers for the reference services pin the same JDK image digest as the runtime stage of the service template's build/Dockerfile. Bump the two together.
