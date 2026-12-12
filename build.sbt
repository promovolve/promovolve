import scala.collection.Seq

ThisBuild / organization := "promovolve"
ThisBuild / scalaVersion := "3.10.1"
val pekkoVersion                = "1.4.0"
val pekkoHttpVersion            = "1.4.0"
val pekkoProjectionVersion      = "1.1.0"
val pekkoManagementVersion      = "1.2.1"
val logbackVersion              = "1.6.3"
val pekkoQuartzSchedulerVersion = "1.3.0-pekko-1.1.x"
val tapirVersion = "1.13.33"
// Pinned with the image it starts (see PostgresTestContainer).
val testcontainersVersion       = "1.21.4"

// Keep Pekko on pekkoVersion when tapir pulls a newer stream/slf4j.
ThisBuild / dependencyOverrides ++= Seq(
  "org.apache.pekko" %% "pekko-actor"            % pekkoVersion,
  "org.apache.pekko" %% "pekko-stream"           % pekkoVersion,
  "org.apache.pekko" %% "pekko-slf4j"            % pekkoVersion,
  "org.apache.pekko" %% "pekko-protobuf-v3"      % pekkoVersion,
  "org.apache.pekko" %% "pekko-http"             % pekkoHttpVersion,
  "org.apache.pekko" %% "pekko-http-core"        % pekkoHttpVersion,
  "org.apache.pekko" %% "pekko-http-spray-json"  % pekkoHttpVersion,
  "org.apache.pekko" %% "pekko-http-xml"         % pekkoHttpVersion,
  "org.apache.pekko" %% "pekko-parsing"          % pekkoHttpVersion,
)

ThisBuild / scalacOptions :=
  Seq(
    "-feature",
    "-unchecked",
    "-deprecation",
    "-Werror",
    // `$name` in Scaladoc warns, but `doc` still succeeds. Cook at compile
    // time so -Werror fails the build.
    "-Xcook-comments",
    "-encoding", "utf8",
    "-Xmax-inlines:128",
    // Permanent guardrails for the two unused-symbol categories with the
    // highest signal-to-noise ratio. Imports are mechanical to clean up
    // (never false-positive); private members nobody calls are real dead
    // code. Explicit/implicit/pattern unused-warnings are off — those
    // need case-by-case judgment and the warning churn isn't worth it.
    "-Wunused:imports",
    "-Wunused:privates",
  )

// Fork JVM for run to keep it alive
Compile / run / fork := true
Compile / run / connectInput := true

// LMDB durable DData uses java.nio internals and JNI on Java 25.
Compile / run / javaOptions ++= Seq(
  "--add-opens", "java.base/java.nio=ALL-UNNAMED",
  "--add-opens", "java.base/sun.nio.ch=ALL-UNNAMED",
  "--enable-native-access=ALL-UNNAMED"
)

lazy val root = (project in file("."))
  .aggregate(core, browser, api)
  .settings(
    publish / skip := true
  )

lazy val core = (project in file("modules/core"))
  .dependsOn(browser)
  .settings(commonSettings)
  .settings(
    // Protobuf (scalapb) — Phase 1 of the wire-format migration: cluster
    // TRANSPORT messages move to schema-defined protos (persistence stays
    // Jackson). Protos live in modules/core/src/main/protobuf/.
    Compile / PB.targets := Seq(
      scalapb.gen(scala3Sources = true) -> (Compile / sourceManaged).value / "scalapb"
    ),
    libraryDependencies ++= Seq(
      "com.thesamet.scalapb" %% "scalapb-runtime" % scalapb.compiler.Version.scalapbVersion % "protobuf",
      "com.thesamet.scalapb" %% "scalapb-runtime" % scalapb.compiler.Version.scalapbVersion,
    ),
  )

lazy val browser = (project in file("modules/browser"))
  .settings(commonSettings)

lazy val api = (project in file("modules/api"))
  // test->test as well: api's specs use the shared `promovolve.Integration`
  // tag that lives in core's test sources.
  .dependsOn(core % "compile->compile;test->test")
  .enablePlugins(JavaAppPackaging)
  .settings(
    commonSettings,
    // Cluster formation via Kubernetes API discovery (multi-pod sharding).
    // Only started when PEKKO_CLUSTER_BOOTSTRAP=on; inert otherwise.
    libraryDependencies ++= Seq(
      "org.apache.pekko" %% "pekko-management"                   % pekkoManagementVersion,
      "org.apache.pekko" %% "pekko-management-cluster-bootstrap" % pekkoManagementVersion,
      "org.apache.pekko" %% "pekko-management-cluster-http"      % pekkoManagementVersion,
      "org.apache.pekko" %% "pekko-discovery-kubernetes-api"     % pekkoManagementVersion,
      "org.apache.pekko" %% "pekko-discovery"                    % pekkoVersion,
    ),
    Compile / mainClass := Some("promovolve.api.Main"),
    // Fork JVM for run to keep it alive
    Compile / run / fork := true,
    Compile / run / connectInput := true,
    // Pass environment variables to forked JVM
    Compile / run / envVars ++= sys.env,
    // LMDB durable DData uses java.nio internals and JNI on Java 25.
    Compile / run / javaOptions ++= Seq(
      "--add-opens", "java.base/java.nio=ALL-UNNAMED",
      "--add-opens", "java.base/sun.nio.ch=ALL-UNNAMED",
      "--enable-native-access=ALL-UNNAMED"
    ),
    // Fast dev loop (sbt-revolver): `sbt "api / ~reStart"` (scripts/dev.sh)
    // recompiles + restarts the API on every source change — same fork/env as
    // `run`, but auto, so a .scala edit is live on :8080 in ~10-20s instead of
    // a 5-min Docker image + k8s roll. reStart doesn't inherit Compile/run, so
    // mirror the JVM flags + env here.
    reStart / mainClass := Some("promovolve.api.Main"),
    reStart / envVars := sys.env,
    reStart / javaOptions ++= Seq(
      "--add-opens", "java.base/java.nio=ALL-UNNAMED",
      "--add-opens", "java.base/sun.nio.ch=ALL-UNNAMED",
      "--enable-native-access=ALL-UNNAMED"
    ),
    // Bake the same LMDB access flags into the `sbt api/stage` launcher
    // (modules/api/target/universal/stage/bin/api) so the container image
    // doesn't have to re-declare them. Used by Dockerfile.api.
    bashScriptExtraDefines ++= Seq(
      """addJava "--add-opens=java.base/java.nio=ALL-UNNAMED"""",
      """addJava "--add-opens=java.base/sun.nio.ch=ALL-UNNAMED"""",
      """addJava "--enable-native-access=ALL-UNNAMED""""
    )
  )

// Database integration tests (GH #23). DELIBERATELY NOT aggregated by root,
// so `sbt test` — the deterministic gate CI runs — never reaches it: this
// project needs Docker, pulls a TimescaleDB image and runs the real
// docker/init-db.sql. Run it on purpose:
//
//   sbt dbIt/test
//
// Forked so the container's JDBC pools and the shutdown hook that stops it
// live in their own JVM, away from the gate's test JVM.
lazy val dbIt = (project in file("modules/db-it"))
  .dependsOn(core % "compile->compile;test->test")
  .settings(
    commonSettings,
    publish / skip := true,
    Test / fork := true,
    // A forked JVM starts with an EMPTY environment, so Testcontainers cannot
    // see DOCKER_HOST / the Docker Desktop socket and reports "no Docker
    // environment" on a machine where Docker is running fine.
    Test / envVars ++= sys.env,
    libraryDependencies ++= Seq(
      "org.testcontainers" % "testcontainers" % testcontainersVersion % Test,
      "org.testcontainers" % "postgresql"     % testcontainersVersion % Test
    )
  )

lazy val commonSettings = Seq(
  libraryDependencies ++= Seq(
    // Pekko
    "org.apache.pekko"       %% "pekko-actor-typed"            % pekkoVersion,
    "org.apache.pekko"       %% "pekko-cluster-typed"          % pekkoVersion,
    "org.apache.pekko"       %% "pekko-cluster-sharding-typed" % pekkoVersion,
    "org.apache.pekko"       %% "pekko-stream-typed"           % pekkoVersion,
    "org.apache.pekko"       %% "pekko-persistence-typed"      % pekkoVersion,
    "org.apache.pekko"       %% "pekko-serialization-jackson"  % pekkoVersion,
    "org.apache.pekko"       %% "pekko-http"                   % pekkoHttpVersion,
    "org.apache.pekko"       %% "pekko-http-spray-json"        % pekkoHttpVersion,
    "org.apache.pekko"       %% "pekko-http-xml"               % pekkoHttpVersion,  // Explicit version to avoid conflict with pekko-connectors-s3
    // Persistence (PostgreSQL)
    "org.apache.pekko"       %% "pekko-persistence-jdbc"       % "1.4.0",
    // Slick 3.6 crosses the PVP binary-compatibility boundary used by the Pekko JDBC/Projection artifacts.
    "com.typesafe.slick"     %% "slick"                        % "3.5.2",
    "com.typesafe.slick"     %% "slick-hikaricp"               % "3.5.2",
    "org.postgresql"          % "postgresql"                   % "42.7.15",
    // Pekko Projection (for dashboard read-side)
    "org.apache.pekko"       %% "pekko-projection-core"        % pekkoProjectionVersion,
    "org.apache.pekko"       %% "pekko-projection-slick"       % pekkoProjectionVersion,
    // Utilities
    "io.github.samueleresca" %% "pekko-quartz-scheduler"       % pekkoQuartzSchedulerVersion,
    "ch.qos.logback"          % "logback-classic"              % logbackVersion,
    "com.github.jkugiya"     %% "ulid-scala"                   % "1.0.6",
    "com.microsoft.playwright" % "playwright"                  % "1.65.2",
    "org.apache.commons"      % "commons-math3"                % "3.6.1",  // Beta distribution for Thompson Sampling
    "com.github.blemale"     %% "scaffeine"                    % "5.3.0",  // Scala wrapper for Caffeine cache
    "com.google.guava"        % "guava"                        % "33.8.0-jre",  // InternetDomainName (public-suffix eTLD+1 for auto-approve trust)
    "com.sksamuel.scrimage"   % "scrimage-webp"                % "4.6.11",   // WebP encoder (bundles cwebp/dwebp native binaries)
    "org.apache.pekko"       %% "pekko-connectors-s3"          % "1.2.0",   // S3/R2 connector (streaming)
    "com.softwaremill.sttp.tapir" %% "tapir-pekko-http-server" % tapirVersion,
    "com.softwaremill.sttp.tapir" %% "tapir-json-spray"        % tapirVersion,
    "com.softwaremill.sttp.tapir" %% "tapir-openapi-docs"      % tapirVersion,
    "com.softwaremill.sttp.tapir" %% "tapir-swagger-ui-bundle" % tapirVersion,
    // Test
    "org.scalatest"          %% "scalatest"                    % "3.2.20"     % Test,
    "org.scalatestplus"      %% "scalacheck-1-17"              % "3.2.18.0"   % Test,
    "org.apache.pekko"       %% "pekko-actor-testkit-typed"    % pekkoVersion % Test,
    "org.apache.pekko"       %% "pekko-testkit"                % pekkoVersion % Test,
    "org.apache.pekko"       %% "pekko-stream-testkit"         % pekkoVersion % Test,
    "org.apache.pekko"       %% "pekko-persistence-testkit"    % pekkoVersion % Test
  ),
  // `sbt test` is the behavioral gate CI runs, so it must be deterministic on
  // a clean checkout: no credentials, no host tools. Tests that reach a live
  // LLM provider or shell out to ffmpeg carry the `promovolve.Integration`
  // tag (see modules/core/src/test/scala/promovolve/TestTags.scala) and are
  // excluded here. Run them deliberately, keys in the environment:
  //   sbt "testOnly * -- -n promovolve.Integration"
  Test / testOptions += Tests.Argument(TestFrameworks.ScalaTest, "-l", "promovolve.Integration")
)
