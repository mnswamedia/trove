const color = (name) => `rgb(var(--${name}) / <alpha-value>)`;

/** Colours are named by role. Their light and dark values are in src/styles.css. */
export default {
  content: ["./index.html", "./src/**/*.js"],
  future: { hoverOnlyWhenSupported: true }, // otherwise a tapped button stays highlighted on phones
  theme: {
    extend: {
      colors: {
        page: color("page"),
        surface: color("surface"),
        raised: color("raised"),
        subtle: color("subtle"),
        hover: color("hover"),
        active: color("active"),
        line: color("line"),
        field: color("field"),
        "field-line": color("field-line"),
        ink: color("ink"),
        heading: color("heading"),
        muted: color("muted"),
        faint: color("faint"),
        accent: color("accent"),
        primary: color("primary"),
        "on-primary": color("on-primary"),
        track: color("track"),
        like: color("like"),
        good: color("good"),
        busy: color("busy"),
        bad: color("bad")
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans Variable"', "system-ui", "sans-serif"],
        mono: ['"JetBrains Mono Variable"', "ui-monospace", "monospace"]
      },
      screens: { xs: "420px" }
    }
  }
};
