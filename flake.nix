{
  description = "Run and test the Pi Cursor Tether extension";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { self, nixpkgs }:
    let
      eachSystem = nixpkgs.lib.genAttrs [ "aarch64-darwin" "aarch64-linux" "x86_64-linux" ];
      pkgsFor = system: import nixpkgs { inherit system; };
      app = pkg: name: {
        type = "app";
        program = "${pkg}/bin/${name}";
        meta.description = if name == "pi-cursor-tether" then "Run Pi with Cursor Tether" else "Test a live Pi-to-Cursor turn";
      };
    in {
      packages = eachSystem (system:
        let
          pkgs = pkgsFor system;
          # Pi is pinned as a dev dependency and shipped with the Nix tester.
          package = pkgs.buildNpmPackage (finalAttrs: {
            pname = "pi-cursor-tether";
            version = "0.1.0";
            src = self;
            nodejs = pkgs.nodejs_24;
            npmDepsHash = "sha256-31MYAFI2Uu20j11BApAFhi+Yy9FtiyNyIfX5rlNy+jQ=";
            npmFlags = [ "--ignore-scripts" ];
            nativeBuildInputs = [ pkgs.makeWrapper ];
            dontNpmBuild = true;
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              export HOME="$TMPDIR/pi-cursor-tether-home"
              mkdir -p "$HOME"
              npm run check
              npm run test:e2e
              runHook postCheck
            '';
            installPhase = ''
              runHook preInstall
              root="$out/lib/pi-cursor-tether"
              mkdir -p "$root/test"
              cp -r extensions src scripts node_modules package.json LICENSE NOTICE.md "$root/"
              cp -r test/fixtures "$root/test/"
              makeWrapper ${finalAttrs.nodejs}/bin/node "$out/bin/pi-cursor-tether" \
                --add-flags "$root/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js -e $root/extensions/index.ts"
              makeWrapper ${finalAttrs.nodejs}/bin/node "$out/bin/pi-cursor-tether-smoke" \
                --add-flags "$root/scripts/e2e.mjs"
              runHook postInstall
            '';
          });
        in { default = package; });
      checks = eachSystem (system: { inherit (self.packages.${system}) default; });
      apps = eachSystem (system:
        let package = self.packages.${system}.default;
        in {
          default = app package "pi-cursor-tether";
          smoke = app package "pi-cursor-tether-smoke";
        });
      devShells = eachSystem (system:
        let pkgs = pkgsFor system;
        in { default = pkgs.mkShell { packages = [ pkgs.nodejs_24 ]; }; });
    };
}
