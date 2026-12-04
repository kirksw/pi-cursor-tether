{
  description = "Run and test the Pi Grok Tether extension";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { self, nixpkgs }:
    let
      eachSystem = nixpkgs.lib.genAttrs [ "aarch64-darwin" "aarch64-linux" "x86_64-linux" ];
      pkgsFor = system: import nixpkgs {
        inherit system;
        config.allowUnfreePredicate = pkg: builtins.elem (nixpkgs.lib.getName pkg) [ "grok-build" "cursor-cli" ];
      };
      app = pkg: name: {
        type = "app";
        program = "${pkg}/bin/${name}";
        meta.description = if name == "pi-grok-tether" then "Run Pi with Grok Tether" else "Test a live Pi-to-Grok turn";
      };
    in {
      packages = eachSystem (system:
        let
          pkgs = pkgsFor system;
          # Pi is pinned as a dev dependency and shipped with the Nix tester.
          package = pkgs.buildNpmPackage (finalAttrs: {
            pname = "pi-grok-tether";
            version = "0.1.0";
            src = self;
            nodejs = pkgs.nodejs_24;
            npmDepsHash = "sha256-f1xUHWNfGzDtx7NPfOFMYVqOdL5nsY5ALe3gcq+00Kc=";
            npmFlags = [ "--ignore-scripts" ];
            nativeBuildInputs = [ pkgs.makeWrapper ];
            dontNpmBuild = true;
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              export HOME="$TMPDIR/pi-grok-tether-home"
              mkdir -p "$HOME"
              npm run check
              npm run test:e2e
              runHook postCheck
            '';
            installPhase = ''
              runHook preInstall
              root="$out/lib/pi-grok-tether"
              mkdir -p "$root/test"
              cp -r extensions src scripts node_modules package.json LICENSE NOTICE.md "$root/"
              cp -r test/fixtures "$root/test/"
              makeWrapper ${finalAttrs.nodejs}/bin/node "$out/bin/pi-grok-tether" \
                --set-default PI_GROK_TETHER_COMMAND ${pkgs.grok-build}/bin/grok \
                --set-default PI_CURSOR_TETHER_COMMAND ${pkgs.cursor-cli}/bin/cursor-agent \
                --add-flags "$root/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js -e $root/extensions/index.ts"
              makeWrapper ${finalAttrs.nodejs}/bin/node "$out/bin/pi-grok-tether-smoke" \
                --set-default PI_GROK_TETHER_COMMAND ${pkgs.grok-build}/bin/grok \
                --add-flags "$root/scripts/e2e.mjs"
              runHook postInstall
            '';
          });
        in { default = package; inherit (pkgs) cursor-cli grok-build; });
      checks = eachSystem (system: { inherit (self.packages.${system}) default; });
      apps = eachSystem (system:
        let package = self.packages.${system}.default;
        in {
          default = app package "pi-grok-tether";
          smoke = app package "pi-grok-tether-smoke";
          cursor = {
            type = "app";
            program = "${self.packages.${system}.cursor-cli}/bin/cursor-agent";
            meta.description = "Run the pinned legacy Cursor Agent CLI";
          };
          grok = {
            type = "app";
            program = "${self.packages.${system}.grok-build}/bin/grok";
            meta.description = "Run the pinned Grok Build CLI";
          };
        });
      devShells = eachSystem (system:
        let pkgs = pkgsFor system;
        in { default = pkgs.mkShell { packages = [ pkgs.nodejs_24 pkgs.grok-build pkgs.cursor-cli ]; }; });
    };
}
