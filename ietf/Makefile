# Builds the Internet-Draft as plain text and HTML (the two formats the IETF shows).
# Needs: gem install kramdown-rfc; pip install xml2rfc
DRAFT := draft-rekt-mailpact
VERSION := 00

all: build/$(DRAFT)-$(VERSION).txt build/$(DRAFT)-$(VERSION).html

build/$(DRAFT)-$(VERSION).xml: $(DRAFT).md
	mkdir -p build
	kramdown-rfc $< > $@

build/$(DRAFT)-$(VERSION).txt build/$(DRAFT)-$(VERSION).html: build/$(DRAFT)-$(VERSION).xml
	xml2rfc --no-network --text --html $< --path build

clean:
	rm -rf build .refcache

.PHONY: all clean
